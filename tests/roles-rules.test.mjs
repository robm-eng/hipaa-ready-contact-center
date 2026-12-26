import test from "node:test";
import assert from "node:assert/strict";
import {
  PERMISSIONS,
  PERMISSION_CHOICES,
  STARTING_ROLES,
  STARTING_ROLE_IDS,
  CHOICE_PERMISSIONS,
  NON_CHOICE_PERMISSIONS,
  ADMIN_ONLY_PERMISSIONS,
  roleCan as roleCanRule,
  roleRecord,
  roleName,
  permissionsForRole,
  canUseButton as canUseButtonFromList,
  canSeeView as canSeeViewFromList,
  validateRolePermissions,
  validateRoleName,
  permissionDiff,
  permissionLabel,
  PERMISSION_LABELS,
} from "../lib/roles.mjs";
import {
  roleCan,
  canUseButton,
  canSeeView,
  scopeFor,
  viewerScope,
  readVisibility,
} from "../lib/access.mjs";

const roles = STARTING_ROLES;

test("three starting roles exist with ids and names, admin locked to every permission", () => {
  assert.deepEqual(STARTING_ROLE_IDS, ["agent", "supervisor", "admin"]);
  assert.deepEqual(
    STARTING_ROLES.map((role) => [role.id, role.name, role.built_in]),
    [
      ["agent", "Agent", true],
      ["supervisor", "Supervisor", true],
      ["admin", "Admin", true],
    ],
  );
  for (const role of STARTING_ROLES) {
    assert.ok(Array.isArray(role.permissions));
    assert.equal(role.version, 0);
    assert.equal(role.created_at, null);
    assert.equal(role.updated_at, null);
  }
  // Admin is always every known permission, including future names added to the table.
  const admin = roleRecord([], "admin");
  assert.equal(roleCanRule(admin, "users:manage"), true);
  assert.equal(roleCanRule(admin, "roles:manage"), true);
  assert.equal(roleCanRule(admin, "audit:read"), true);
  assert.equal(roleCanRule(admin, "unknown:permission"), false);
  // Stored admin records cannot lose permissions.
  const trimmed = { ...admin, permissions: ["call:own"] };
  assert.equal(roleCanRule(trimmed, "settings:write"), true);
  assert.equal(roleCanRule(trimmed, "future:new"), false);
});

test("admin-only permissions are refused to every other starting role", () => {
  assert.deepEqual([...ADMIN_ONLY_PERMISSIONS].sort(), [
    "audit:read",
    "roles:manage",
    "users:manage",
  ]);
  for (const permission of ADMIN_ONLY_PERMISSIONS) {
    assert.equal(roleCan("agent", permission), false, permission);
    assert.equal(roleCan("supervisor", permission), false, permission);
    assert.equal(roleCan("admin", permission), true, permission);
  }
  // Supervisor lost audit:read.
  assert.equal(roleCan("supervisor", "audit:read"), false);
  // Texting and clinician permissions remain in starting sets, but are not choices.
  for (const permission of ["texting:read", "texting:send"]) {
    assert.equal(roleCan("agent", permission), true, permission);
    assert.equal(roleCan("supervisor", permission), true, permission);
  }
  for (const permission of ["texting:assign", "texting:consent"]) {
    assert.equal(roleCan("agent", permission), false, permission);
    assert.equal(roleCan("supervisor", permission), true, permission);
  }
  assert.equal(roleCan("admin", "clinicians:manage"), true);
  assert.equal(roleCan("supervisor", "clinicians:manage"), false);
});

test("one choice table covers calls, everyone's calls and setup with labels and needs", () => {
  const byKey = Object.fromEntries(PERMISSION_CHOICES.map((choice) => [choice.key, choice]));
  const expect = (key, group, label, grants, needs) => {
    const choice = byKey[key];
    assert.ok(choice, key);
    assert.equal(choice.group, group, key);
    assert.equal(choice.label, label, key);
    assert.deepEqual([...choice.grants].sort(), [...grants].sort(), key);
    assert.deepEqual([...choice.needs].sort(), [...needs].sort(), key);
  };
  expect("calls.take", "Calls", "Take and make calls", [
    "call:own",
    "agent:own",
    "outcome:own",
    "callbacks:work",
    "recording:control",
  ], []);
  expect("calls.transfer", "Calls", "Transfer and bring in colleagues", [
    "call:transfer",
    "call:bring_in",
  ], ["calls.take"]);
  expect("calls.transfer_outside", "Calls", "Transfer to outside numbers", [
    "call:transfer_outside",
  ], ["calls.transfer"]);
  expect("calls.see_all", "Everyone's calls", "See everyone's calls, notes and history", [
    "state:full",
  ], []);
  expect("calls.listen", "Everyone's calls", "Listen to live calls", ["call:listen"], [
    "calls.see_all",
  ]);
  expect("calls.coach", "Everyone's calls", "Coach staff during a call", ["call:coach"], [
    "calls.listen",
  ]);
  expect("calls.join", "Everyone's calls", "Join a live call", ["call:join"], [
    "calls.listen",
  ]);
  expect("calls.recordings", "Everyone's calls", "Play recordings and read transcripts", [
    "recording:listen",
  ], ["calls.see_all"]);
  expect(
    "calls.recording_manage",
    "Everyone's calls",
    "Delete recordings and set how long they are kept",
    ["recording:manage"],
    ["calls.recordings"],
  );
  expect("calls.reports_view", "Everyone's calls", "See reports", ["reports:view"], [
    "calls.see_all",
  ]);
  expect("calls.reports_export", "Everyone's calls", "Export reports", ["reports:export"], [
    "calls.reports_view",
  ]);
  expect("setup.lines", "Setup", "Lines: limits, hours and who answers", [
    "lines:manage",
  ], ["calls.see_all"]);
  expect("setup.routing", "Setup", "Phone menu, greetings and number routing", [
    "routing:write",
  ], ["calls.see_all"]);
  expect("setup.settings", "Setup", "General settings", ["settings:write"], []);
  // Every choice grant is a real permission and every need is a real choice.
  for (const choice of PERMISSION_CHOICES) {
    for (const permission of choice.grants) {
      assert.equal(Object.hasOwn(PERMISSIONS, permission), true, `${choice.key} -> ${permission}`);
    }
    for (const need of choice.needs) assert.ok(byKey[need], `${choice.key} needs ${need}`);
  }
  assert.equal(
    CHOICE_PERMISSIONS.size + NON_CHOICE_PERMISSIONS.size,
    Object.keys(PERMISSIONS).length,
  );
  for (const permission of ["users:manage", "roles:manage", "audit:read", "texting:read", "clinicians:manage"]) {
    assert.equal(NON_CHOICE_PERMISSIONS.has(permission), true, permission);
  }
});

test("validateRolePermissions refuses unknown permissions and missing needs", () => {
  const take = PERMISSION_CHOICES.find((choice) => choice.key === "calls.take");
  const listen = PERMISSION_CHOICES.find((choice) => choice.key === "calls.listen");
  const unknown = validateRolePermissions(["call:own", "made:up"]);
  assert.equal(unknown.ok, false);
  assert.equal(unknown.error, "unknown_permission");
  assert.equal(unknown.permission, "made:up");

  const missingNeed = validateRolePermissions([...listen.grants]);
  assert.equal(missingNeed.ok, false);
  assert.equal(missingNeed.error, "missing_need");
  assert.equal(missingNeed.permission, "call:listen");

  const outside = validateRolePermissions(["call:transfer_outside"]);
  assert.equal(outside.ok, false);
  assert.equal(outside.error, "missing_need");

  const transfer = PERMISSION_CHOICES.find((choice) => choice.key === "calls.transfer");
  const outsideWithTransfer = validateRolePermissions([
    ...take.grants,
    ...transfer.grants,
    "call:transfer_outside",
  ]);
  assert.equal(outsideWithTransfer.ok, true, JSON.stringify(outsideWithTransfer));

  // Non-choice permissions are refused for new roles.
  for (const permission of NON_CHOICE_PERMISSIONS) {
    const refused = validateRolePermissions(["call:own", permission]);
    assert.equal(refused.ok, false, permission);
    assert.equal(refused.error, "permission_not_allowed", permission);
  }
  // ...but preserved for starting roles that already hold them.
  const keep = validateRolePermissions([...take.grants, "texting:read", "texting:send"], {
    preserve: ["texting:read", "texting:send"],
  });
  assert.equal(keep.ok, true);
  assert.deepEqual(
    keep.permissions.filter((p) => p.startsWith("texting:")),
    ["texting:read", "texting:send"],
  );
  // Submitting a non-choice permission the starting role does not hold is refused.
  const extra = validateRolePermissions([...take.grants, "texting:assign"], {
    preserve: ["texting:read", "texting:send"],
  });
  assert.equal(extra.ok, false);
  assert.equal(extra.error, "permission_not_allowed");

  assert.equal(validateRolePermissions(null).ok, false);
  assert.equal(validateRolePermissions([1]).ok, false);
  const dup = validateRolePermissions([...take.grants, ...take.grants]);
  assert.equal(dup.ok, true);
  assert.equal(dup.permissions.length, take.grants.length);
  assert.deepEqual([...dup.permissions].sort(), [...take.grants].sort());
});

test("choice permissions are all or nothing: a partial choice is refused", () => {
  const take = PERMISSION_CHOICES.find((choice) => choice.key === "calls.take");
  const transfer = PERMISSION_CHOICES.find((choice) => choice.key === "calls.transfer");
  for (const missing of take.grants) {
    const partial = take.grants.filter((permission) => permission !== missing);
    const refused = validateRolePermissions(partial);
    assert.equal(refused.ok, false, `missing ${missing}`);
    assert.equal(refused.error, "partial_choice", `missing ${missing}`);
  }
  const halfTransfer = validateRolePermissions([...take.grants, "call:transfer"]);
  assert.equal(halfTransfer.ok, false);
  assert.equal(halfTransfer.error, "partial_choice");
  const fullTransfer = validateRolePermissions([...take.grants, ...transfer.grants]);
  assert.equal(fullTransfer.ok, true, JSON.stringify(fullTransfer));
});

test("permissionDiff reports which permissions came and went", () => {
  assert.deepEqual(
    permissionDiff(["call:own", "state:full"], ["call:own", "call:listen"]),
    { added: ["call:listen"], removed: ["state:full"] },
  );
  assert.deepEqual(permissionDiff(["call:own"], ["call:own"]), { added: [], removed: [] });
});

test("role records resolve from stored records or the starting roles", () => {
  const custom = {
    id: "team_lead",
    name: "Team lead",
    permissions: ["call:own", "agent:own", "outcome:own", "callbacks:work", "recording:control", "state:full"],
    built_in: false,
    version: 1,
    created_at: "2026-12-24T12:00:00.000Z",
    updated_at: "2026-12-24T12:00:00.000Z",
  };
  const stored = [custom];
  assert.equal(roleRecord(stored, "team_lead"), custom);
  assert.equal(roleRecord(stored, "nobody"), null);
  assert.equal(roleName(stored, "team_lead"), "Team lead");
  assert.equal(roleName(stored, "agent"), "Agent");
  assert.equal(roleName(stored, "nobody"), "");
  // A stored starting role overrides its starting permissions, except admin.
  const changedSupervisor = { ...roles[1], permissions: ["call:own"], version: 3 };
  const withChanged = [changedSupervisor];
  assert.deepEqual([...permissionsForRole(withChanged, "supervisor")], ["call:own"]);
  assert.equal(roleCanRule(roleRecord(withChanged, "supervisor"), "state:full"), false);
  assert.equal(roleCanRule(roleRecord(withChanged, "supervisor"), "call:own"), true);
  assert.equal(roleCanRule(roleRecord(withChanged, "admin"), "settings:write"), true);
  assert.equal(roleCanRule("team_lead", "state:full"), false);
});

test("canUseButton and canSeeView take a permission list, not a role name", () => {
  const agent = roleRecord(roles, "agent").permissions;
  const supervisor = roleRecord(roles, "supervisor").permissions;
  const admin = roleRecord(roles, "admin").permissions;
  assert.equal(canUseButtonFromList(agent, "callTake"), true);
  assert.equal(canUseButtonFromList(agent, "peopleManage"), false);
  assert.equal(canUseButtonFromList(supervisor, "supervisorListen"), true);
  assert.equal(canUseButtonFromList(supervisor, "auditRead"), false);
  assert.equal(canUseButtonFromList(admin, "auditRead"), true);
  assert.equal(canUseButtonFromList("admin", "callTake"), false);
  assert.equal(canUseButtonFromList(undefined, "callTake"), false);
  assert.equal(canUseButton("admin", "callTake"), false);
  assert.equal(canUseButton(admin, "toString"), false);
  assert.equal(canUseButton(admin, "no_such_button"), false);
  const views = ["work", "operations", "history", "setup", "privacy"];
  assert.deepEqual(views.filter((v) => canSeeViewFromList(agent, v)), ["work", "history", "privacy"]);
  assert.deepEqual(views.filter((v) => canSeeViewFromList(supervisor, v)), [
    "work",
    "operations",
    "history",
    "setup",
    "privacy",
  ]);
  assert.deepEqual(views.filter((v) => canSeeViewFromList(admin, v)), views);
  assert.equal(canSeeView("admin", "setup"), false);
  // History opens with call:own or state:full, whichever a custom role has.
  assert.equal(canSeeViewFromList(["state:full"], "history"), true);
  assert.equal(canSeeViewFromList(["call:own"], "history"), true);
  assert.equal(canSeeViewFromList(["state:full"], "work"), false);
  assert.equal(canSeeViewFromList(["call:own"], "operations"), false);
  assert.equal(canSeeViewFromList([], "history"), false);
  assert.equal(canSeeViewFromList(["state:full"], "setup"), false);
});

test("scope, viewerScope and readVisibility follow permissions, not role names", () => {
  const agent = roleRecord(roles, "agent");
  const supervisor = roleRecord(roles, "supervisor");
  const admin = roleRecord(roles, "admin");
  assert.deepEqual(scopeFor({ role: "agent", staff_id: "agt_maya" }, agent), {
    scope: "own",
    own: true,
    all: false,
    manage: false,
    staffId: "agt_maya",
  });
  assert.deepEqual(scopeFor({ role: "supervisor", staff_id: "agt_luis" }, supervisor), {
    scope: "all",
    own: true,
    all: true,
    manage: false,
    staffId: "agt_luis",
  });
  assert.equal(scopeFor({ role: "admin" }, admin).manage, true);
  assert.equal(scopeFor({ role: "nobody" }, null).scope, "none");

  const custom = {
    id: "listener",
    name: "Listener",
    permissions: ["state:full"],
    built_in: false,
  };
  const ownOnly = { id: "helper", name: "Helper", permissions: ["call:own"], built_in: false };
  const nothing = { id: "blank", name: "Blank", permissions: [], built_in: false };
  assert.equal(roleCanRule(custom, "state:full"), true);
  assert.equal(roleCanRule(custom, "call:own"), false);
  assert.equal(roleCanRule(ownOnly, "call:own"), true);
  assert.equal(roleCanRule(nothing, "call:own"), false);

  // Viewers carry their permission list; no role-name lookup.
  const supervisorViewer = { id: "u1", kind: "person", role: "supervisor", permissions: supervisor.permissions, agentId: "agt_luis" };
  assert.deepEqual(viewerScope(supervisorViewer), { scope: "all" });
  const agentViewer = { id: "u2", kind: "person", role: "agent", permissions: agent.permissions, agentId: "agt_maya" };
  assert.deepEqual(viewerScope(agentViewer), { scope: "own", agentId: "agt_maya" });
  const customViewer = { id: "u3", kind: "person", role: "listener", permissions: custom.permissions, agentId: null };
  assert.deepEqual(viewerScope(customViewer), { scope: "all" });
  const ownViewer = { id: "u4", kind: "person", role: "helper", permissions: ownOnly.permissions, agentId: "agt_x" };
  assert.deepEqual(viewerScope(ownViewer), { scope: "own", agentId: "agt_x" });
  const bareViewer = { id: "u5", kind: "person", role: "agent", agentId: "agt_maya" };
  assert.deepEqual(viewerScope(bareViewer), { scope: "none" });
  assert.deepEqual(viewerScope({ kind: "operator", role: "admin" }), { scope: "all" });
  assert.deepEqual(viewerScope({ kind: "local", role: "admin" }), { scope: "all" });
  assert.deepEqual(viewerScope(null), { scope: "none" });

  const customRead = readVisibility(customViewer);
  assert.equal(customRead.scope, "all");
  assert.equal(customRead.call({ agent_id: "anyone" }), true);
  const agentRead = readVisibility(agentViewer);
  assert.equal(agentRead.scope, "own");
  assert.equal(agentRead.call({ agent_id: "agt_maya" }), true);
  assert.equal(agentRead.call({ agent_id: "agt_luis" }), false);
  assert.equal(readVisibility(bareViewer).scope, "none");
});

test("role names follow one rule: trimmed, up to 60 characters, letters and marks, no controls", () => {
  assert.deepEqual(validateRoleName("  Floor Lead  "), { ok: true, name: "Floor Lead" });
  assert.deepEqual(validateRoleName("Équipe d’accueil — José Núñez"), {
    ok: true,
    name: "Équipe d’accueil — José Núñez",
  });
  assert.deepEqual(validateRoleName("e\u0301quipe"), { ok: true, name: "e\u0301quipe" });
  assert.deepEqual(validateRoleName("Claims: Desk to Go"), {
    ok: true,
    name: "Claims: Desk to Go",
  });
  assert.deepEqual(validateRoleName("A".repeat(60)), { ok: true, name: "A".repeat(60) });
  assert.deepEqual(validateRoleName("é".repeat(60)), { ok: true, name: "é".repeat(60) });
  assert.deepEqual(validateRoleName("e\u0301".repeat(30)), {
    ok: true,
    name: "e\u0301".repeat(30),
  });

  assert.deepEqual(validateRoleName("A".repeat(61)), { ok: false, error: "name_too_long" });
  assert.deepEqual(validateRoleName("é".repeat(61)), { ok: false, error: "name_too_long" });
  assert.deepEqual(validateRoleName(""), { ok: false, error: "name_required" });
  assert.deepEqual(validateRoleName("   "), { ok: false, error: "name_required" });
  assert.deepEqual(validateRoleName(undefined), { ok: false, error: "name_required" });
  assert.deepEqual(validateRoleName(42), { ok: false, error: "name_required" });
  for (const bad of [
    "Line\nBreak",
    "Tab\tName",
    "Carriage\rReturn",
    "Null\u0000Name",
    "Zero\u200BWidth",
    "Line\u2028Separator",
    "Paragraph\u2029Separator",
    "+15551234567",
    "12345",
    "---",
    "😀😀",
    "lone\uD800surrogate",
  ]) {
    assert.deepEqual(validateRoleName(bad), { ok: false, error: "name_invalid" }, bad);
  }
});

test("permission labels come from the one choice table plus the shared non-choice labels", () => {
  for (const choice of PERMISSION_CHOICES) {
    for (const permission of choice.grants) {
      assert.equal(permissionLabel(permission), choice.label, permission);
      assert.equal(PERMISSION_LABELS[permission], choice.label, permission);
    }
  }
  assert.equal(permissionLabel("settings:write"), "General settings");
  assert.equal(permissionLabel("lines:manage"), "Lines: limits, hours and who answers");
  assert.equal(permissionLabel("routing:write"), "Phone menu, greetings and number routing");
  assert.equal(permissionLabel("audit:read"), "Read the activity log");
  assert.equal(permissionLabel("texting:read"), "Read messages");
  assert.equal(permissionLabel("texting:send"), "Send messages");
  assert.equal(permissionLabel("texting:assign"), "Assign message threads");
  assert.equal(permissionLabel("texting:consent"), "Record message consent");
  assert.equal(permissionLabel("users:manage"), "Manage people");
  assert.equal(permissionLabel("roles:manage"), "Manage roles");
  assert.equal(permissionLabel("clinicians:manage"), "Manage clinicians");
  assert.equal(permissionLabel("made:up"), "another permission");
  assert.equal(permissionLabel(undefined), "another permission");
  for (const permission of Object.keys(PERMISSIONS)) {
    assert.equal(typeof PERMISSION_LABELS[permission], "string", permission);
    assert.ok(PERMISSION_LABELS[permission].length > 0, permission);
  }
});
