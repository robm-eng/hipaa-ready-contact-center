// Pure role and permission rules. Browser-safe: no storage, network, timers,
// or Date.now(). The Center's role records are the source of truth; a missing
// record means the starting role is in effect.
// Complete section 1 permission table. Colon names only; no admin wildcard or
// inheritance and deleted names are absent.
const PERMISSION_NAMES = [
  "call:own",
  "agent:own",
  "outcome:own",
  "state:full",
  "audit:read",
  "call:transfer",
  "call:transfer_outside",
  "call:bring_in",
  "call:listen",
  "call:coach",
  "call:join",
  "texting:read",
  "texting:send",
  "texting:assign",
  "texting:consent",
  "recording:control",
  "recording:listen",
  "recording:manage",
  "reports:view",
  "reports:export",
  "lines:manage",
  "callbacks:work",
  "routing:write",
  "settings:write",
  "users:manage",
  "roles:manage",
  "clinicians:manage",
];

export const ADMIN_ONLY_PERMISSIONS = Object.freeze([
  "users:manage",
  "roles:manage",
  "audit:read",
]);

export const STARTING_ROLE_IDS = Object.freeze(["agent", "supervisor", "admin"]);

const AGENT_STARTING = Object.freeze([
  "call:own",
  "agent:own",
  "outcome:own",
  "call:transfer",
  "call:transfer_outside",
  "call:bring_in",
  "recording:control",
  "callbacks:work",
  "texting:read",
  "texting:send",
]);

const SUPERVISOR_STARTING = Object.freeze([
  "call:own",
  "agent:own",
  "outcome:own",
  "state:full",
  "call:transfer",
  "call:transfer_outside",
  "call:bring_in",
  "call:listen",
  "call:coach",
  "call:join",
  "recording:control",
  "recording:listen",
  "reports:view",
  "reports:export",
  "lines:manage",
  "callbacks:work",
  "texting:read",
  "texting:send",
  "texting:assign",
  "texting:consent",
]);

const ADMIN_STARTING = Object.freeze(PERMISSION_NAMES);

export const STARTING_ROLES = Object.freeze([
  Object.freeze({
    id: "agent",
    name: "Agent",
    permissions: AGENT_STARTING,
    built_in: true,
    version: 0,
    created_at: null,
    updated_at: null,
  }),
  Object.freeze({
    id: "supervisor",
    name: "Supervisor",
    permissions: SUPERVISOR_STARTING,
    built_in: true,
    version: 0,
    created_at: null,
    updated_at: null,
  }),
  Object.freeze({
    id: "admin",
    name: "Admin",
    permissions: ADMIN_STARTING,
    built_in: true,
    version: 0,
    created_at: null,
    updated_at: null,
  }),
]);

const STARTING_BY_ID = new Map(STARTING_ROLES.map((role) => [role.id, role]));

// Compatibility matrix shape: { agent, supervisor, admin } booleans for each
// permission name, derived from the starting roles.
export const PERMISSIONS = Object.freeze(
  Object.fromEntries(
    PERMISSION_NAMES.map((name) => [
      name,
      {
        agent: AGENT_STARTING.includes(name),
        supervisor: SUPERVISOR_STARTING.includes(name),
        admin: true,
      },
    ]),
  ),
);

// One table for the role screen and the server: each choice names its plain
// label, group, permissions granted, and which other choices it needs.
export const PERMISSION_CHOICES = Object.freeze([
  Object.freeze({
    key: "calls.take",
    label: "Take and make calls",
    group: "Calls",
    grants: Object.freeze([
      "call:own",
      "agent:own",
      "outcome:own",
      "callbacks:work",
      "recording:control",
    ]),
    needs: Object.freeze([]),
  }),
  Object.freeze({
    key: "calls.transfer",
    label: "Transfer and bring in colleagues",
    group: "Calls",
    grants: Object.freeze(["call:transfer", "call:bring_in"]),
    needs: Object.freeze(["calls.take"]),
  }),
  Object.freeze({
    key: "calls.transfer_outside",
    label: "Transfer to outside numbers",
    group: "Calls",
    grants: Object.freeze(["call:transfer_outside"]),
    needs: Object.freeze(["calls.transfer"]),
  }),
  Object.freeze({
    key: "calls.see_all",
    label: "See everyone's calls, notes and history",
    group: "Everyone's calls",
    grants: Object.freeze(["state:full"]),
    needs: Object.freeze([]),
  }),
  Object.freeze({
    key: "calls.listen",
    label: "Listen to live calls",
    group: "Everyone's calls",
    grants: Object.freeze(["call:listen"]),
    needs: Object.freeze(["calls.see_all"]),
  }),
  Object.freeze({
    key: "calls.coach",
    label: "Coach staff during a call",
    group: "Everyone's calls",
    grants: Object.freeze(["call:coach"]),
    needs: Object.freeze(["calls.listen"]),
  }),
  Object.freeze({
    key: "calls.join",
    label: "Join a live call",
    group: "Everyone's calls",
    grants: Object.freeze(["call:join"]),
    needs: Object.freeze(["calls.listen"]),
  }),
  Object.freeze({
    key: "calls.recordings",
    label: "Play recordings and read transcripts",
    group: "Everyone's calls",
    grants: Object.freeze(["recording:listen"]),
    needs: Object.freeze(["calls.see_all"]),
  }),
  Object.freeze({
    key: "calls.recording_manage",
    label: "Delete recordings and set how long they are kept",
    group: "Everyone's calls",
    grants: Object.freeze(["recording:manage"]),
    needs: Object.freeze(["calls.recordings"]),
  }),
  Object.freeze({
    key: "calls.reports_view",
    label: "See reports",
    group: "Everyone's calls",
    grants: Object.freeze(["reports:view"]),
    needs: Object.freeze(["calls.see_all"]),
  }),
  Object.freeze({
    key: "calls.reports_export",
    label: "Export reports",
    group: "Everyone's calls",
    grants: Object.freeze(["reports:export"]),
    needs: Object.freeze(["calls.reports_view"]),
  }),
  Object.freeze({
    key: "setup.lines",
    label: "Lines: limits, hours and who answers",
    group: "Setup",
    grants: Object.freeze(["lines:manage"]),
    needs: Object.freeze(["calls.see_all"]),
  }),
  Object.freeze({
    key: "setup.routing",
    label: "Phone menu, greetings and number routing",
    group: "Setup",
    grants: Object.freeze(["routing:write"]),
    needs: Object.freeze(["calls.see_all"]),
  }),
  Object.freeze({
    key: "setup.settings",
    label: "General settings",
    group: "Setup",
    grants: Object.freeze(["settings:write"]),
    needs: Object.freeze([]),
  }),
]);

// One label table for the role screen and the activity log: choice labels
// come straight from the table above; the few permissions outside choices have
// their own plain words here.
const NON_CHOICE_PERMISSION_LABELS = Object.freeze({
  "audit:read": "Read the activity log",
  "texting:read": "Read messages",
  "texting:send": "Send messages",
  "texting:assign": "Assign message threads",
  "texting:consent": "Record message consent",
  "users:manage": "Manage people",
  "roles:manage": "Manage roles",
  "clinicians:manage": "Manage clinicians",
});

export const PERMISSION_LABELS = Object.freeze({
  ...Object.fromEntries(
    PERMISSION_CHOICES.flatMap((choice) =>
      choice.grants.map((permission) => [permission, choice.label]),
    ),
  ),
  ...NON_CHOICE_PERMISSION_LABELS,
});

export function permissionLabel(permission) {
  return typeof permission === "string" && Object.hasOwn(PERMISSION_LABELS, permission)
    ? PERMISSION_LABELS[permission]
    : "another permission";
}

const CHOICE_BY_KEY = new Map(PERMISSION_CHOICES.map((choice) => [choice.key, choice]));

export const CHOICE_PERMISSIONS = new Set(
  PERMISSION_CHOICES.flatMap((choice) => choice.grants),
);
export const NON_CHOICE_PERMISSIONS = new Set(
  PERMISSION_NAMES.filter((name) => !CHOICE_PERMISSIONS.has(name)),
);
const GRANTING_CHOICES = new Map();
for (const choice of PERMISSION_CHOICES) {
  for (const permission of choice.grants) {
    if (!GRANTING_CHOICES.has(permission)) GRANTING_CHOICES.set(permission, []);
    GRANTING_CHOICES.get(permission).push(choice);
  }
}

export function isKnownPermission(action) {
  return typeof action === "string" && Object.hasOwn(PERMISSIONS, action);
}

function roleList(roles) {
  if (!roles) return [];
  if (Array.isArray(roles)) return roles;
  if (roles instanceof Map) return [...roles.values()];
  if (typeof roles === "object") return Object.values(roles);
  return [];
}

// Resolve one role id against stored role records, falling back to the three
// starting roles when no record has been written yet. Admin is always present.
export function roleRecord(roles, id) {
  const roleId = typeof id === "string" ? id : "";
  if (!roleId) return null;
  for (const record of roleList(roles)) {
    if (record && typeof record === "object" && record.id === roleId) {
      if (roleId === "admin") {
        return { ...record, name: record.name || "Admin", permissions: [...PERMISSION_NAMES], built_in: true };
      }
      return record;
    }
  }
  const starting = STARTING_BY_ID.get(roleId);
  if (!starting) return null;
  if (roleId === "admin") {
    return { ...starting, permissions: [...PERMISSION_NAMES] };
  }
  return starting;
}

export function roleName(roles, id) {
  const record = roleRecord(roles, id);
  return record && typeof record.name === "string" ? record.name : "";
}

// One role-name rule for the server and the activity log. Names are trimmed,
// at most 60 characters (code points), need at least one letter, and may hold
// accents, combining marks and printable punctuation, but no line breaks or
// control characters.
export const ROLE_NAME_MAX = 60;
const ROLE_NAME_CONTROL_RE = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u;

export function validateRoleName(value) {
  if (typeof value !== "string") return { ok: false, error: "name_required" };
  const name = value.trim();
  if (!name) return { ok: false, error: "name_required" };
  if ([...name].length > ROLE_NAME_MAX) return { ok: false, error: "name_too_long" };
  if (ROLE_NAME_CONTROL_RE.test(name)) return { ok: false, error: "name_invalid" };
  if (typeof name.isWellFormed === "function" && !name.isWellFormed()) {
    return { ok: false, error: "name_invalid" };
  }
  if (!/\p{L}/u.test(name)) return { ok: false, error: "name_invalid" };
  return { ok: true, name };
}

// Audit details store a role's own name as a JSON string when plain words
// would collide with the detail's separators or legacy role ids.
const ROLE_NAME_RESERVED_WORD_RE =
  /\b(?:to|with|user|role|as|from|for|renamed|added|removed)\b/i;
const ROLE_NAME_LOWERCASE_RE = /^[a-z][a-z0-9_ -]*$/;

export function roleNameToken(name) {
  const text = String(name ?? "");
  const plain =
    text === text.trim() &&
    text.length > 0 &&
    !/["\\\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(text) &&
    !text.includes(": ") &&
    !text.includes("; ") &&
    !ROLE_NAME_RESERVED_WORD_RE.test(text) &&
    !ROLE_NAME_LOWERCASE_RE.test(text);
  return plain ? text : JSON.stringify(text);
}

export function permissionsForRole(roles, id) {
  const record = roleRecord(roles, id);
  if (!record) return [];
  if (record.id === "admin") return [...PERMISSION_NAMES];
  return Array.isArray(record.permissions) ? [...record.permissions] : [];
}

// The one question: may this role (record or starting role id) do this?
export function roleCan(role, action) {
  if (!isKnownPermission(action)) return false;
  if (typeof role === "string") {
    if (!STARTING_BY_ID.has(role)) return false;
    return PERMISSIONS[action][role] === true;
  }
  if (!role || typeof role !== "object") return false;
  if (role.id === "admin" || role.role === "admin") return true;
  const permissions = Array.isArray(role.permissions)
    ? role.permissions
    : typeof role.id === "string" && STARTING_BY_ID.has(role.id)
      ? STARTING_BY_ID.get(role.id).permissions
      : [];
  return permissions.includes(action);
}

// Supervision rights are listen, coach and join. One place decides which of
// them a role change takes away (role records or permission lists).
export const SUPERVISION_ACTIONS = Object.freeze(["call:listen", "call:coach", "call:join"]);

export function lostSupervisionActions(oldRole, newRole) {
  const has = (role, action) =>
    Array.isArray(role) ? role.includes(action) : roleCan(role, action);
  return SUPERVISION_ACTIONS.filter((action) => has(oldRole, action) && !has(newRole, action));
}

// Plain script comparison for a permission list.
export function hasPermission(permissions, action) {
  return Array.isArray(permissions) && isKnownPermission(action) && permissions.includes(action);
}

// Validate a permission list submitted for a role. Starting roles pass the
// non-choice permissions they already hold as `preserve`; new roles pass none.
export function validateRolePermissions(input, options = {}) {
  if (!Array.isArray(input)) return { ok: false, error: "invalid_permissions" };
  const preserve = new Set(
    Array.isArray(options.preserve)
      ? options.preserve.filter((name) => NON_CHOICE_PERMISSIONS.has(name))
      : [],
  );
  const chosen = [];
  const seen = new Set();
  for (const raw of input) {
    if (typeof raw !== "string" || !isKnownPermission(raw)) {
      return { ok: false, error: "unknown_permission", permission: raw };
    }
    if (seen.has(raw)) continue;
    seen.add(raw);
    if (NON_CHOICE_PERMISSIONS.has(raw)) {
      if (!preserve.has(raw)) {
        return { ok: false, error: "permission_not_allowed", permission: raw };
      }
      continue;
    }
    chosen.push(raw);
  }
  const effective = new Set([...chosen, ...preserve]);
  for (const choice of PERMISSION_CHOICES) {
    const present = choice.grants.filter((grant) => effective.has(grant));
    if (present.length > 0 && present.length < choice.grants.length) {
      return {
        ok: false,
        error: "partial_choice",
        choice: choice.key,
        missing: choice.grants.filter((grant) => !effective.has(grant)),
      };
    }
  }
  for (const permission of effective) {
    for (const choice of GRANTING_CHOICES.get(permission) ?? []) {
      for (const need of choice.needs) {
        const needed = CHOICE_BY_KEY.get(need);
        if (!needed) continue;
        const missing = needed.grants.find((grant) => !effective.has(grant));
        if (missing) {
          return {
            ok: false,
            error: "missing_need",
            permission,
            need,
            missing,
          };
        }
      }
    }
  }
  // Canonical table order keeps records stable across saves.
  const ordered = PERMISSION_NAMES.filter((name) => effective.has(name));
  return { ok: true, permissions: ordered };
}

export function permissionDiff(before, after) {
  const oldSet = new Set(Array.isArray(before) ? before : []);
  const newSet = new Set(Array.isArray(after) ? after : []);
  const added = [...newSet].filter((name) => !oldSet.has(name)).sort();
  const removed = [...oldSet].filter((name) => !newSet.has(name)).sort();
  return { added, removed };
}

// Setup holds several sections. It opens when the role may use at least one.
export const SETUP_PERMISSIONS = Object.freeze([
  "settings:write",
  "lines:manage",
  "users:manage",
  "roles:manage",
  "audit:read",
]);

export function canOpenSetup(permissions) {
  return (
    Array.isArray(permissions) &&
    SETUP_PERMISSIONS.some((permission) => permissions.includes(permission))
  );
}

export function canUseButton(permissions, button) {
  if (typeof button !== "string") return false;
  // Privacy needs no right; every signed-in person can open it.
  if (button === "navPrivacy") return true;
  if (button === "navSetup") return canOpenSetup(permissions);
  if (!Object.hasOwn(BUTTON_PERMISSION_MAP, button)) return false;
  return hasPermission(permissions, BUTTON_PERMISSION_MAP[button]);
}

export function canSeeView(permissions, key) {
  const name = String(key ?? "");
  if (name === "setup") return canOpenSetup(permissions);
  // History opens for anyone who takes calls or sees everyone's calls.
  if (name === "history") {
    return (
      hasPermission(permissions, "call:own") || hasPermission(permissions, "state:full")
    );
  }
  const control = "nav" + name.charAt(0).toUpperCase() + name.slice(1);
  return canUseButton(permissions, control);
}

// A person who loses call:own during a call keeps only the call controls and
// the outcome form until wrap-up is saved. Adds those two rights, nothing else.
export function pagePermissions(permissions, { finishing = false } = {}) {
  const list = Array.isArray(permissions) ? permissions : [];
  if (!finishing) return list;
  const next = new Set(list);
  next.add("call:own");
  next.add("outcome:own");
  return PERMISSION_NAMES.filter((name) => next.has(name));
}

// Menu order used to pick the first page a person can see when the asked
// page is not allowed. Privacy needs no right, so there is always a page.
export const PAGE_ORDER = Object.freeze([
  "work",
  "operations",
  "history",
  "setup",
  "privacy",
]);

export function firstPage(asked, permissions) {
  const list = Array.isArray(permissions) ? permissions : [];
  const page = typeof asked === "string" ? asked : "";
  if (page && canSeeView(list, page)) return page;
  for (const key of PAGE_ORDER) {
    if (canSeeView(list, key)) return key;
  }
  return "privacy";
}

// Shared with access.mjs and re-exported there.
export const BUTTON_PERMISSION_MAP = Object.freeze({
  navWork: "call:own",
  navOperations: "state:full",
  navHistory: "call:own",
  navReports: "reports:view",
  navSetup: "settings:write",
  navPrivacy: "call:own",
  peopleManage: "users:manage",
  rolesManage: "roles:manage",
  setupSave: "settings:write",
  callTake: "call:own",
  demoCaller: "state:full",
  callDial: "call:own",
  callControl: "call:own",
  callTransfer: "call:transfer",
  callTransferOutside: "call:transfer_outside",
  callBringIn: "call:bring_in",
  callbacksWork: "callbacks:work",
  wrapOutcome: "outcome:own",
  supervisorListen: "call:listen",
  supervisorCoach: "call:coach",
  supervisorJoin: "call:join",
  recordingManage: "recording:manage",
  reportsView: "reports:view",
  reportsExport: "reports:export",
  linesManage: "lines:manage",
  textingAssign: "texting:assign",
  textingConsent: "texting:consent",
  auditRead: "audit:read",
  menuView: "state:full",
  menuEdit: "routing:write",
});


// Role records live in the Center state as role:<id>. Pure helper to pull them.
export function roleRecordsFrom(records) {
  if (!records || typeof records !== "object") return [];
  return Object.entries(records)
    .filter(([key, value]) => key.startsWith("role:") && value && typeof value === "object")
    .map(([, value]) => value);
}

// The one function answering "may this person do this" from the role record
// in the Center state for this turn.
export function mayDo(roles, person, action) {
  const role = roleRecord(roles, person?.role ?? person?.id ?? person);
  return roleCan(role, action);
}

export function permissionsForPerson(roles, person) {
  const id = person?.role ?? person;
  return permissionsForRole(roles, id);
}

// Permission list for a viewer object. Person and user viewers carry their
// list; legacy internal viewers fall back to starting roles.
export function viewerPermissions(viewer) {
  if (!viewer || typeof viewer !== "object") return [];
  if (Array.isArray(viewer.permissions)) return viewer.permissions;
  if (viewer.kind === "operator" || viewer.kind === "local") return permissionsForRole([], "admin");
  if (viewer.kind === "user" || viewer.kind === undefined) return permissionsForRole([], viewer.role);
  return [];
}

export function ownOnlyPermissions(permissions) {
  return hasPermission(permissions, "call:own") && !hasPermission(permissions, "state:full");
}

export function canViewAllPermissions(permissions) {
  return hasPermission(permissions, "state:full");
}

export function roleNeedsStaff(role) {
  return roleCan(role, "call:own") && !roleCan(role, "state:full");
}

export function roleTakesCalls(role) {
  return roleCan(role, "call:own");
}

// Viewer scopes follow the permission list the viewer carries, never a role
// name copied at sign-in.
export function viewerScope(viewer) {
  if (!viewer || typeof viewer !== "object") return { scope: "none" };
  if (viewer.kind === "operator" || viewer.kind === "local") return { scope: "all" };
  const permissions = viewerPermissions(viewer);
  if (!Array.isArray(permissions) || permissions.length === 0) return { scope: "none" };
  if (permissions.includes("state:full")) return { scope: "all" };
  if (permissions.includes("call:own") && viewer.agentId) {
    return { scope: "own", agentId: String(viewer.agentId) };
  }
  return { scope: "none" };
}

export function readVisibility(viewer) {
  const scope = viewerScope(viewer);
  if (scope.scope === "all") {
    const allowed = () => true;
    return {
      scope: "all",
      call: allowed,
      note: allowed,
      callback: allowed,
      message: allowed,
      messageThread: allowed,
      fax: allowed,
    };
  }
  if (scope.scope === "own") {
    const agentId = String(scope.agentId);
    const ownIds = new Set([agentId]);
    if (viewer.id != null && String(viewer.id).trim() !== "") ownIds.add(String(viewer.id));
    const ownsCall = (record) => {
      if (!record || typeof record !== "object") return false;
      if (record.agent_id != null && String(record.agent_id) === agentId) return true;
      return (
        Array.isArray(record.parts) &&
        record.parts.some((part) => part && part.agent_id != null && String(part.agent_id) === agentId)
      );
    };
    const ownsAssignment = (record) =>
      Boolean(
        record &&
          typeof record === "object" &&
          record.assigned_to != null &&
          ownIds.has(String(record.assigned_to)),
      );
    return {
      scope: "own",
      agentId,
      call: ownsCall,
      note: ownsCall,
      callback: ownsCall,
      message: (message, thread = null) =>
        ownsAssignment(message) || Boolean(thread && ownsAssignment(thread)),
      messageThread: ownsAssignment,
      fax: ownsAssignment,
    };
  }
  const denied = () => false;
  return {
    scope: "none",
    call: denied,
    note: denied,
    callback: denied,
    message: denied,
    messageThread: denied,
    fax: denied,
  };
}

// --- Role screen rules: check boxes, summaries and save notices ---

// Choices in the order the server sent them, grouped by their group label.
export function choiceGroups(choices = PERMISSION_CHOICES) {
  const groups = [];
  for (const choice of Array.isArray(choices) ? choices : []) {
    if (!choice || typeof choice !== "object") continue;
    const name = typeof choice.group === "string" ? choice.group : "";
    let group = groups.find((entry) => entry.name === name);
    if (!group) {
      group = { name, choices: [] };
      groups.push(group);
    }
    group.choices.push(choice);
  }
  return groups;
}

// A choice is ticked only when every permission it grants is present.
export function checkedChoiceKeys(permissions, choices = PERMISSION_CHOICES) {
  const list = Array.isArray(choices) ? choices : [];
  const held = new Set(Array.isArray(permissions) ? permissions : []);
  return list
    .filter(
      (choice) =>
        choice &&
        typeof choice === "object" &&
        Array.isArray(choice.grants) &&
        choice.grants.length > 0 &&
        choice.grants.every((grant) => held.has(grant)),
    )
    .map((choice) => choice.key);
}

function orderChoiceKeys(keys, list) {
  const wanted = new Set(keys);
  return list.filter((choice) => wanted.has(choice.key)).map((choice) => choice.key);
}

// Ticking a choice ticks what it needs; unticking one unticks everything that
// needs it. Returns the next ticked keys and which choices changed.
export function toggleChoice(selected, key, choices = PERMISSION_CHOICES) {
  const list = Array.isArray(choices) ? choices : [];
  const byKey = new Map(list.map((choice) => [choice.key, choice]));
  const current = new Set(
    (Array.isArray(selected) ? selected : []).filter((item) => byKey.has(item)),
  );
  const before = new Set(current);
  if (!byKey.has(key)) {
    return { selected: orderChoiceKeys(current, list), added: [], removed: [] };
  }
  if (!current.has(key)) {
    const stack = [key];
    while (stack.length > 0) {
      const next = stack.pop();
      if (current.has(next)) continue;
      const choice = byKey.get(next);
      if (!choice) continue;
      current.add(next);
      for (const need of Array.isArray(choice.needs) ? choice.needs : []) {
        if (byKey.has(need) && !current.has(need)) stack.push(need);
      }
    }
  } else {
    current.delete(key);
    let changed = true;
    while (changed) {
      changed = false;
      for (const choice of list) {
        if (!current.has(choice.key)) continue;
        const needs = Array.isArray(choice.needs) ? choice.needs : [];
        if (needs.some((need) => !current.has(need))) {
          current.delete(choice.key);
          changed = true;
        }
      }
    }
  }
  const added = list.filter((choice) => current.has(choice.key) && !before.has(choice.key)).map((choice) => choice.key);
  const removed = list.filter((choice) => !current.has(choice.key) && before.has(choice.key)).map((choice) => choice.key);
  return { selected: orderChoiceKeys(current, list), added, removed };
}

// Short line under the choices when a tick or untick had to change another
// choice too.
export function toggleChoiceNote(result, key, choices = PERMISSION_CHOICES) {
  const list = Array.isArray(choices) ? choices : [];
  const byKey = new Map(list.map((choice) => [choice.key, choice]));
  const label = (choiceKey) => byKey.get(choiceKey)?.label || choiceKey;
  const othersAdded = (result?.added ?? []).filter((item) => item !== key);
  const othersRemoved = (result?.removed ?? []).filter((item) => item !== key);
  if (othersAdded.length > 0) {
    return `Also ticks ${othersAdded.map(label).join(" and ")}.`;
  }
  if (othersRemoved.length > 0) {
    return `Also unticks ${othersRemoved.map(label).join(" and ")}.`;
  }
  return "";
}

// Turn ticked choices back into the ordered permission list the server takes.
// Non-choice permissions already held by a starting role stay as they were.
export function permissionsFromChoices(selected, options = {}) {
  const choices = Array.isArray(options.choices) ? options.choices : PERMISSION_CHOICES;
  const preserve = (Array.isArray(options.preserve) ? options.preserve : []).filter((name) =>
    NON_CHOICE_PERMISSIONS.has(name),
  );
  const keys = new Set(Array.isArray(selected) ? selected : []);
  const grants = [];
  for (const choice of choices) {
    if (!keys.has(choice.key)) continue;
    for (const grant of Array.isArray(choice.grants) ? choice.grants : []) grants.push(grant);
  }
  const checked = validateRolePermissions([...grants, ...preserve], { preserve });
  if (checked.ok) return checked.permissions;
  const wanted = new Set([...grants, ...preserve]);
  return PERMISSION_NAMES.filter((name) => wanted.has(name));
}

// One plain line for the roles list, from the choices a role holds.
export function roleSummary(role, choices = PERMISSION_CHOICES) {
  if (!role || role.id === "admin" || role.role === "admin") {
    return "Can do everything. This role can't be changed.";
  }
  const keys = new Set(checkedChoiceKeys(role.permissions, choices));
  const held = new Set(Array.isArray(role.permissions) ? role.permissions : []);
  const parts = [];
  if (keys.has("calls.take")) parts.push("Takes calls");
  if (keys.has("calls.see_all")) parts.push("sees everyone's calls");
  if (keys.has("calls.transfer") || keys.has("calls.transfer_outside")) parts.push("transfers calls");
  if (keys.has("calls.listen") || keys.has("calls.coach") || keys.has("calls.join")) {
    parts.push("supervises live calls");
  }
  if (keys.has("calls.recordings") || keys.has("calls.recording_manage")) parts.push("recordings");
  if (keys.has("calls.reports_view") || keys.has("calls.reports_export")) parts.push("reports");
  if (keys.has("setup.lines") || keys.has("setup.routing") || keys.has("setup.settings")) parts.push("setup");
  if (held.has("users:manage")) parts.push("manages people");
  if (held.has("roles:manage")) parts.push("manages roles");
  if (held.has("audit:read")) parts.push("reads the activity log");
  if (held.has("clinicians:manage")) parts.push("manages clinicians");
  if (parts.length === 0) return "No permissions yet.";
  const [first, ...rest] = parts;
  return [first, ...rest].join(", ") + ".";
}

export function activePeopleForRole(roleId, people = []) {
  return (Array.isArray(people) ? people : []).filter(
    (person) => person && person.active && person.role === roleId,
  );
}

// Counts and current use for a role among active people, used by the
// change notice before saving.
export function roleUseSummary(roleId, people = []) {
  const active = activePeopleForRole(roleId, people);
  let onCallCount = 0;
  let usingListen = false;
  let usingCoach = false;
  let usingJoin = false;
  for (const person of active) {
    if (person.work && person.work.on_call) onCallCount += 1;
    const uses = Array.isArray(person.supervising) ? person.supervising : [];
    if (uses.includes("listen")) usingListen = true;
    if (uses.includes("coach")) usingCoach = true;
    if (uses.includes("join")) usingJoin = true;
  }
  return { activeCount: active.length, onCallCount, usingListen, usingCoach, usingJoin };
}

// Plain lines shown before saving a role change.
export function roleChangeNotice({
  oldPermissions = [],
  newPermissions = [],
  activeCount = 0,
  onCallCount = 0,
  usingListen = false,
  usingCoach = false,
  usingJoin = false,
} = {}) {
  const before = new Set(Array.isArray(oldPermissions) ? oldPermissions : []);
  const after = new Set(Array.isArray(newPermissions) ? newPermissions : []);
  const lost = (name) => before.has(name) && !after.has(name);
  const reallyChanges =
    before.size !== after.size || [...before].some((name) => !after.has(name));
  const changeLine =
    activeCount > 0 && reallyChanges
      ? `This changes what ${activeCount} ${activeCount === 1 ? "person" : "people"} can do, starting with their next action.`
      : "";
  const warnings = [];
  if (lost("call:listen") && usingListen) {
    warnings.push(
      "Someone with this role is listening to a live call now. Listening stops when you save.",
    );
  }
  if (lost("call:coach") && usingCoach) {
    warnings.push(
      "Someone with this role is coaching a live call now. Coaching stops when you save.",
    );
  }
  if (lost("call:join") && usingJoin) {
    warnings.push(
      "Someone with this role is joining a live call now. Joining stops when you save.",
    );
  }
  if (lost("call:own") && onCallCount > 0) {
    warnings.push(
      onCallCount === 1
        ? "Someone with this role is on a call now. They can finish that call and wrap up, then they go Offline."
        : `${onCallCount} people with this role are on calls now. They can finish those calls and wrap up, then they go Offline.`,
    );
  }
  return { changeLine, warnings };
}

export const ROLE_STALE_MESSAGE = "Someone else changed this role. Load it again.";
export const ROLES_ADMIN_NOTE =
  "Only Admins can manage people and roles and read the activity log.";
