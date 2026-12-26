// Matrix check for dynamic roles: three starting roles plus two made-up roles
// are run against every Center event type and every mutating API route's
// permission gate. Decisions must follow the role permission list only.
import test from "node:test";
import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  ADMIN_ONLY_PERMISSIONS,
  PERMISSION_CHOICES,
  PERMISSIONS,
  applyChange,
  hasPermission,
  permissionsForRole,
  roleRecord,
} from "../lib/access.mjs";
import { validateRolePermissions } from "../lib/roles.mjs";
import {
  ACCESS_RULES,
  authorize,
} from "../lib/center/people.mjs";
import { productionPlans } from "../lib/center/plans.mjs";
import { requireAction, requireAnyAction } from "../lib/viewer.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const API_DIR = path.join(ROOT, "app", "api");
const MUTATING = new Set(["POST", "PUT", "PATCH", "DELETE"]);
const NOW = 1_700_000_000_000;
const HOUR = 60 * 60 * 1000;
const iso = (ms) => new Date(ms).toISOString();

const grantsOf = (...keys) => [
  ...new Set(
    keys.flatMap((key) => PERMISSION_CHOICES.find((choice) => choice.key === key)?.grants ?? [key]),
  ),
];

function madeRole(id, name, keys) {
  const check = validateRolePermissions(grantsOf(...keys));
  assert.equal(check.ok, true, `${id}: ${JSON.stringify(check)}`);
  return {
    id,
    name,
    permissions: check.permissions,
    built_in: false,
    version: 1,
    created_at: iso(NOW - 10000),
    updated_at: iso(NOW - 10000),
  };
}

const FLOOR_LEAD = madeRole("role_floor_lead", "Floor Lead", [
  "calls.take",
  "calls.transfer",
  "calls.transfer_outside",
  "calls.see_all",
  "calls.listen",
  "calls.coach",
  "calls.join",
]);

const REPORTS = madeRole("role_reports", "Reports", [
  "calls.see_all",
  "calls.recordings",
  "calls.recording_manage",
  "calls.reports_view",
  "calls.reports_export",
  "setup.lines",
  "setup.routing",
  "setup.settings",
]);

const ROLE_RECORDS = [FLOOR_LEAD, REPORTS];

// key, stored role id, display name
export const MATRIX_ROLES = [
  { key: "agent", id: "agent", name: "Agent" },
  { key: "supervisor", id: "supervisor", name: "Supervisor" },
  { key: "admin", id: "admin", name: "Admin" },
  { key: "lead", id: FLOOR_LEAD.id, name: FLOOR_LEAD.name },
  { key: "reports", id: REPORTS.id, name: REPORTS.name },
];

const STAFF = Object.fromEntries(MATRIX_ROLES.map((role) => [role.key, `agt_${role.key}`]));

function matrixState() {
  const records = {};
  for (const record of ROLE_RECORDS) records[`role:${record.id}`] = record;
  records["queue:q_intake"] = {
    id: "q_intake",
    name: "Intake",
    skill: "intake",
    priority: 5,
  };
  for (const role of MATRIX_ROLES) {
    const staffId = STAFF[role.key];
    records[`person:person_${role.key}`] = {
      id: `person_${role.key}`,
      username: `${role.key}.matrix`,
      display_name: `${role.name} Matrix`,
      role: role.id,
      staff_id: staffId,
      active: true,
      password_hash: "hash",
      password_salt: "salt",
      must_change_password: false,
      auth_source: "password",
      version: 1,
      created_at: iso(NOW - 10000),
      updated_at: iso(NOW - 10000),
    };
    records[`session:sess_${role.key}`] = {
      id: `sess_${role.key}`,
      user_id: `person_${role.key}`,
      created_at: iso(NOW - 5000),
      expires_at: iso(NOW + 12 * HOUR),
      idle_at: iso(NOW),
      revoked_at: null,
    };
    records[`agent:${staffId}`] = {
      id: staffId,
      kind: "agent",
      display_name: `${role.name} Matrix`,
      role_label: "Coordinator",
      skills: [{ skill: "intake", proficiency: 9 }],
      status: "Available",
      endpoint_type: "pstn",
      endpoint_value: "+15555550100",
    };
    // Keep the live call for own checks but turn off the finishing-call grace
    // so a role without call:own is refused by the role gate, not allowed.
    records[`access:staff:${staffId}`] = {
      status: "Available",
      liveCall: false,
      wrapUp: false,
      offered: false,
      finishingCall: false,
    };
    records[`call:call_${role.key}`] = {
      id: `call_${role.key}`,
      direction: "inbound",
      state: "bridged",
      queue_id: "q_intake",
      line_id: "q_intake",
      skill: "intake",
      priority: 5,
      agent_id: staffId,
      offered_agent_id: staffId,
      connected_at: iso(NOW - 5000),
      waiting_since: iso(NOW - 5000),
      queue_entered_at: iso(NOW - 5000),
      created_at: iso(NOW - 5000),
      updated_at: iso(NOW - 5000),
      callback_id: null,
      staff_audio: "pstn",
      relay_version: 1,
      parts: [
        {
          id: `part_${role.key}`,
          agent_id: staffId,
          role: "owner",
          started_at: iso(NOW - 5000),
          ended_at: null,
        },
      ],
      transfer: {
        id: `tr_${role.key}`,
        kind: "talk_first",
        from: staffId,
        to: staffId,
        target: { kind: "agent", id: staffId, label: `${role.name} Matrix` },
        state: "offering",
        offered_at: iso(NOW - 1000),
      },
      joining: { agentId: staffId },
      disposition: null,
    };
    records[`callback:cb_${role.key}`] = {
      id: `cb_${role.key}`,
      phone: "+15555550111",
      name: "Fictional Caller",
      reason: "Callback requested",
      queue_id: "q_intake",
      skill: "intake",
      status: "pending",
      call_id: null,
      agent_id: staffId,
      offered_agent_id: staffId,
      attempts: 0,
      asked_count: 0,
      order_since: iso(NOW - 1000),
      created_at: iso(NOW - 1000),
    };
  }
  return records;
}

const STATE = matrixState();

function eventFor(type, rule, role) {
  const staffId = STAFF[role.key];
  const event = { type, session_id: `sess_${role.key}`, agentId: staffId };
  if (rule.staffActor) {
    event.supervisorId = staffId;
    event.actorId = staffId;
  }
  if (rule.modeAction) {
    event.mode = "listen";
  }
  if (rule.own) {
    event.callId = `call_${role.key}`;
    event.partId = `part_${role.key}`;
  }
  if (rule.callbackLine || rule.callbackOwn) {
    event.callbackId = `cb_${role.key}`;
    event.lineId = "q_intake";
    event.queueId = "q_intake";
  }
  if (rule.target === "role") {
    const record = roleRecord(ROLE_RECORDS, role.id);
    event.role_id = role.id;
    event.target_version = Number(record?.version ?? 0);
  }
  return event;
}

test("five roles follow their permission lists for every Center event type", () => {
  const plans = productionPlans();
  const eventTypes = new Set([...Object.keys(ACCESS_RULES), ...Object.keys(plans)]);
  assert.ok(eventTypes.size >= 100, `expected the full event table, saw ${eventTypes.size}`);
  let checkedPersonRules = 0;
  for (const type of eventTypes) {
    const rule = ACCESS_RULES[type];
    assert.ok(rule, `missing rule for ${type}`);
    for (const role of MATRIX_ROLES) {
      const permissions = permissionsForRole(ROLE_RECORDS, role.id);
      const event = eventFor(type, rule, role);
      if (rule.kind === "public") {
        assert.equal(authorize(STATE, { type }, NOW).allow, true, `${type} public`);
        continue;
      }
      if (rule.kind === "internal") {
        assert.equal(authorize(STATE, { type, internal: true }, NOW).allow, true, `${type} internal`);
        const personTry = authorize(STATE, event, NOW);
        assert.equal(personTry.allow, false, `${type} person cannot post an internal event`);
        assert.equal(personTry.reason, "internal_only", type);
        continue;
      }
      if (rule.kind === "unlock") {
        assert.equal(authorize(STATE, event, NOW).allow, true, `${type} unlock ${role.id}`);
        continue;
      }
      assert.ok(rule.kind === "person" || rule.kind === "either", `${type} kind ${rule.kind}`);
      const action = rule.signedIn
        ? "auth:sign_out"
        : rule.modeAction
          ? "call:listen"
          : rule.action ?? "call:own";
      const result = authorize(STATE, event, NOW);
      if (!Object.hasOwn(PERMISSIONS, action)) {
        // Session-only actions like changing your own password are not role permissions.
        assert.equal(result.allow, true, `${type} session-only action ${action} (${role.id})`);
        continue;
      }
      checkedPersonRules += 1;
      if (!hasPermission(permissions, action)) {
        assert.equal(result.allow, false, `${type} ${role.id} lacks ${action}`);
        assert.equal(result.reason, "role", `${type} ${role.id} lacks ${action}`);
      } else {
        assert.notEqual(result.reason, "role", `${type} ${role.id} has ${action}`);
        assert.equal(result.reason, undefined, `${type} ${role.id} has ${action}: ${JSON.stringify(result)}`);
      }
    }
  }
  assert.ok(checkedPersonRules >= 200, `checked role rules ${checkedPersonRules}`);
});

test("a role changed mid-flight flips the same event on the next turn", () => {
  const state = matrixState();
  const probe = { type: "app.presence", session_id: "sess_agent", agentId: "agt_agent" };
  const before = authorize(state, probe, NOW);
  assert.equal(before.allow, true);
  const changed = {
    ...state,
    "role:agent": {
      ...roleRecord([], "agent"),
      permissions: grantsOf("setup.settings"),
      version: 1,
      created_at: iso(NOW),
      updated_at: iso(NOW),
    },
  };
  const after = authorize(changed, probe, NOW);
  assert.equal(after.allow, false);
  assert.equal(after.reason, "role");
});

// --- every mutating API route against all five roles ------------------------

async function routeFiles(dir) {
  const entries = await readdir(dir, { withFileTypes: true });
  const files = [];
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) files.push(...(await routeFiles(full)));
    else if (entry.isFile() && entry.name === "route.js") files.push(full);
  }
  return files;
}

function relative(file) {
  return path.relative(ROOT, file).split(path.sep).join("/");
}

function exportedMethods(source) {
  const methods = [];
  const pattern = /^export\s+(?:async\s+)?(?:function|const)\s+(GET|POST|PUT|PATCH|DELETE)\b/gm;
  let match;
  while ((match = pattern.exec(source))) methods.push(match[1]);
  return methods;
}

function permissionLiterals(source) {
  const names = [];
  const actionLiteral = /requireAction\s*\(\s*[^,]+,\s*(["'])([^"']+)\1\s*\)/g;
  const anyLiteral = /requireAnyAction\s*\(\s*[^,]+,\s*\[([^\]]*)\]\s*\)/g;
  const pressLiteral = /\bpermission\s*:\s*(["'])([^"']+)\1/g;
  let match;
  while ((match = actionLiteral.exec(source))) names.push(match[2]);
  while ((match = anyLiteral.exec(source))) {
    for (const item of match[1].matchAll(/(["'])([^"']+)\1/g)) names.push(item[2]);
  }
  while ((match = pressLiteral.exec(source))) names.push(match[2]);
  return names;
}

// Routes that never take a logged-in person action (sign-in, webhooks, stub).
const NO_PERSON_ACTION = new Set([
  "app/api/auth/change-password/route.js",
  "app/api/auth/first-admin/route.js",
  "app/api/auth/login/route.js",
  "app/api/auth/logout/route.js",
  "app/api/auth/sign-in/route.js",
  "app/api/auth/sign-out/route.js",
  "app/api/auth/unlock/route.js",
  "app/api/recordings/[id]/playback/route.js",
  "app/api/softphone/relay-events/route.js",
  "app/api/telnyx/messaging/webhook/route.js",
  "app/api/telnyx/voice/webhook/route.js",
]);

function liveViewer(role) {
  const now = Date.now();
  const person = {
    id: `person_${role.key}`,
    username: `${role.key}.matrix`,
    display_name: `${role.name} Matrix`,
    role: role.id,
    staff_id: STAFF[role.key],
    active: true,
    must_change_password: false,
    version: 1,
  };
  const session = {
    id: `sess_${role.key}`,
    user_id: person.id,
    created_at: new Date(now - 1000).toISOString(),
    expires_at: new Date(now + HOUR).toISOString(),
    idle_at: new Date(now).toISOString(),
    revoked_at: null,
  };
  return {
    id: person.id,
    name: person.display_name,
    kind: "person",
    role: role.id,
    role_name: role.name,
    permissions: permissionsForRole(ROLE_RECORDS, role.id),
    agentId: STAFF[role.key],
    username: person.username,
    person,
    session,
    staff: null,
  };
}

test("every mutating API route permission gate allows or refuses each of the five roles", async () => {
  const files = (await routeFiles(API_DIR)).sort();
  assert.ok(files.length >= 40);
  const viewers = new Map(MATRIX_ROLES.map((role) => [role.key, liveViewer(role)]));
  let checkedRoutes = 0;
  let checkedPermissions = 0;
  for (const file of files) {
    const source = await readFile(file, "utf8");
    const hasMutating = exportedMethods(source).some((method) => MUTATING.has(method));
    if (!hasMutating) continue;
    const rel = relative(file);
    if (NO_PERSON_ACTION.has(rel)) continue;
    const names = permissionLiterals(source);
    assert.ok(names.length > 0, `${rel} has no permission literal to check`);
    checkedRoutes += 1;
    for (const name of names) {
      assert.equal(Object.hasOwn(PERMISSIONS, name), true, `${rel}: ${name}`);
      checkedPermissions += 1;
      for (const role of MATRIX_ROLES) {
        const viewer = viewers.get(role.key);
        const allowed = hasPermission(viewer.permissions, name);
        const denied = requireAction(viewer, name);
        if (allowed) {
          assert.equal(denied, null, `${rel}: ${role.id} should pass ${name}`);
        } else {
          assert.ok(denied, `${rel}: ${role.id} should be refused ${name}`);
          assert.equal(denied.status, 403, `${rel}: ${role.id} ${name}`);
        }
      }
    }
  }
  // Parked fax, clinician, and patient-text routes were removed from the public template.
  assert.ok(checkedRoutes >= 28, `checked mutating routes ${checkedRoutes}`);
  assert.ok(checkedPermissions >= 50, `checked route permission literals ${checkedPermissions}`);

  // requireAnyAction follows the same list: any allowed name passes, none refuses.
  for (const role of MATRIX_ROLES) {
    const viewer = viewers.get(role.key);
    for (const pair of [
      ["state:full", "settings:write"],
      ["call:listen", "call:coach"],
      ["roles:manage", "users:manage"],
    ]) {
      const expected = pair.some((name) => hasPermission(viewer.permissions, name));
      assert.equal(requireAnyAction(viewer, pair) === null, expected, `${role.id} any ${pair.join("/")}`);
    }
  }
});

test("role names and ids never decide a route: admin-only rights need the permission", async () => {
  for (const role of MATRIX_ROLES) {
    const viewer = liveViewer(role);
    const adminOnly = role.id === "admin";
    for (const permission of ADMIN_ONLY_PERMISSIONS) {
      const denied = requireAction(viewer, permission);
      if (adminOnly || hasPermission(viewer.permissions, permission)) {
        assert.equal(denied, null, `${role.id} ${permission}`);
      } else {
        assert.equal(denied.status, 403, `${role.id} ${permission}`);
        const body = await denied.json();
        assert.equal(body.code, "FORBIDDEN", `${role.id} ${permission}`);
      }
    }
  }
  // A viewer named "admin" with an agent permission list is refused.
  const fakeAdmin = {
    ...liveViewer(MATRIX_ROLES[0]),
    role: "admin",
    role_name: "Admin",
    permissions: permissionsForRole(ROLE_RECORDS, "agent"),
  };
  assert.equal(requireAction(fakeAdmin, "users:manage").status, 403);
  assert.equal(requireAction(fakeAdmin, "roles:manage").status, 403);
  assert.equal(requireAction(fakeAdmin, "audit:read").status, 403);
  // A made-up role viewer with the admin permission list is allowed.
  const customWithPermission = {
    ...liveViewer(MATRIX_ROLES[3]),
    role: "role_custom_check",
    role_name: "Custom Check",
    permissions: permissionsForRole(ROLE_RECORDS, "admin"),
  };
  assert.equal(requireAction(customWithPermission, "users:manage"), null);
  assert.equal(requireAction(customWithPermission, "roles:manage"), null);
  assert.equal(requireAction(customWithPermission, "audit:read"), null);
});

test("last-admin count stays on those holding the admin role id, not made-up roles", () => {
  const person = (id, role, extra = {}) => ({
    id,
    username: id,
    display_name: id,
    role,
    staff_id: null,
    active: true,
    password_hash: "hash",
    password_salt: "salt",
    must_change_password: false,
    auth_source: "password",
    version: 1,
    created_at: iso(NOW - 1000),
    updated_at: iso(NOW - 1000),
    ...extra,
  });
  const sessions = [];
  const actor = { id: "person_actor", role: "admin" };
  const onlyAdmin = [person("person_admin", "admin"), person("person_lead", FLOOR_LEAD.id)];
  let out = applyChange(
    onlyAdmin,
    sessions,
    { kind: "role", person_id: "person_admin", role: FLOOR_LEAD.id },
    actor,
    NOW,
    ROLE_RECORDS,
  );
  assert.equal(out.error, "last_admin");
  out = applyChange(
    onlyAdmin,
    sessions,
    { kind: "remove", person_id: "person_admin" },
    actor,
    NOW,
    ROLE_RECORDS,
  );
  assert.equal(out.error, "last_admin");

  // A made-up role named like an admin or holding every choice permission still
  // does not count: only the admin role id does.
  const adminLike = madeRole("role_admin_like", "Admin Like", PERMISSION_CHOICES.map((c) => c.key).filter((k) => k !== "calls.transfer_outside"));
  const twoStaff = [
    person("person_admin", "admin"),
    person("person_lead", FLOOR_LEAD.id),
    person("person_like", adminLike.id),
  ];
  const rolesWithLike = [FLOOR_LEAD, adminLike];
  out = applyChange(
    twoStaff,
    sessions,
    { kind: "remove", person_id: "person_admin" },
    actor,
    NOW,
    rolesWithLike,
  );
  assert.equal(out.error, "last_admin");

  // With a second real admin, removing the first is allowed.
  const twoAdmins = [
    person("person_admin", "admin"),
    person("person_admin2", "admin"),
    person("person_lead", FLOOR_LEAD.id),
  ];
  out = applyChange(
    twoAdmins,
    sessions,
    { kind: "remove", person_id: "person_admin" },
    { id: "person_admin2", role: "admin" },
    NOW,
    rolesWithLike,
  );
  assert.equal(out.ok, true, JSON.stringify(out));
  assert.equal(out.people.find((row) => row.id === "person_admin").active, false);
});
