import test from "node:test";
import assert from "node:assert/strict";
import { MemoryStore } from "../lib/center/store.mjs";
import { openCenter } from "../lib/center/center.mjs";
import { productionPlans } from "../lib/center/plans.mjs";
import { authorize, ACCESS_RULES } from "../lib/center/people.mjs";
import { listRoleRecords } from "../lib/center/roles.mjs";
import { sessionRecord } from "../lib/center/questions.mjs";
import { activityFor } from "../lib/activity.mjs";
import {
  PERMISSION_CHOICES,
  roleRecord,
  permissionsForRole,
} from "../lib/roles.mjs";

const NOW = 1_700_000_000_000;
const iso = (ms) => new Date(ms).toISOString();
const CRED = { password_hash: "hash-a", password_salt: "salt-a" };

function person(id, role, staffId = null, extra = {}) {
  return {
    id,
    username: id.replace(/^person_/, ""),
    display_name: id.replace(/^person_/, "").replace(/[._]/g, " "),
    role,
    staff_id: staffId,
    active: true,
    password_hash: "hash-a",
    password_salt: "salt-a",
    must_change_password: false,
    auth_source: "password",
    version: 1,
    created_at: iso(NOW - 10000),
    updated_at: iso(NOW - 10000),
    ...extra,
  };
}

function session(id, userId) {
  return {
    id,
    user_id: userId,
    created_at: iso(NOW - 5000),
    expires_at: iso(NOW + 60 * 60 * 1000),
    idle_at: iso(NOW - 1000),
    revoked_at: null,
  };
}

function agent(id, extra = {}) {
  return {
    id,
    kind: "agent",
    display_name: id,
    role_label: "Coordinator",
    skills: [{ skill: "intake", proficiency: 9 }],
    status: "Available",
    endpoint_type: "browser",
    endpoint_value: null,
    ...extra,
  };
}

function call(id, extra = {}) {
  return {
    id,
    direction: "inbound",
    state: "queued",
    queue_id: "q_intake",
    line_id: "q_intake",
    skill: "intake",
    priority: 5,
    agent_id: null,
    offered_agent_id: null,
    connected_at: null,
    waiting_since: iso(NOW - 5000),
    queue_entered_at: iso(NOW - 5000),
    created_at: iso(NOW - 5000),
    updated_at: iso(NOW - 5000),
    callback_id: null,
    staff_audio: "browser",
    relay_version: 1,
    parts: [],
    transfer: null,
    joining: null,
    disposition: null,
    ...extra,
  };
}

const grantsOf = (...keys) => [
  ...new Set(
    keys.flatMap((key) => PERMISSION_CHOICES.find((choice) => choice.key === key)?.grants ?? [key]),
  ),
];

function auditRows(records) {
  return Object.values(records)
    .map((row) => (row && typeof row.audit === "object" ? row.audit : row))
    .filter((row) => row && typeof row.action === "string");
}

async function open(records = {}, now = NOW) {
  const clock = { now };
  const store = new MemoryStore({ records });
  const center = await openCenter({
    store,
    plans: productionPlans(),
    clock: () => clock.now,
  });
  return { center, store, clock };
}

function baseRecords() {
  return {
    settings: { autoRing: false, softphone: false, mode: "demo" },
    "agent:agt_maya": agent("agt_maya"),
    "agent:agt_luis": agent("agt_luis"),
    "queue:q_intake": { id: "q_intake", name: "Intake", skill: "intake", priority: 5 },
    "person:person_admin": person("person_admin", "admin"),
    "session:sess_admin": session("sess_admin", "person_admin"),
    "person:person_maya": person("person_maya", "agent", "agt_maya"),
    "session:sess_maya": session("sess_maya", "person_maya"),
    "person:person_luis": person("person_luis", "supervisor", "agt_luis"),
    "session:sess_luis": session("sess_luis", "person_luis"),
  };
}

async function submit(center, event) {
  return center.submit(event);
}

test("roles: starting roles work with no records; admin is locked; custom role create writes one record and audits role.created", async () => {
  const { center, store } = await open(baseRecords());
  let records = center.read();
  assert.equal(Object.keys(records).filter((key) => key.startsWith("role:")).length, 0);
  const listed = listRoleRecords(records);
  assert.deepEqual(listed.map((role) => [role.id, role.name, role.built_in, role.version]), [
    ["agent", "Agent", true, 0],
    ["supervisor", "Supervisor", true, 0],
    ["admin", "Admin", true, 0],
  ]);
  assert.equal(permissionsForRole([], "admin").length, 27);

  for (const type of ["access.changeRole", "access.putBackRole", "access.deleteRole"]) {
    const out = await submit(center, {
      type,
      session_id: "sess_admin",
      role_id: "admin",
      target_version: 0,
      name: "Boss",
      permissions: ["calls.take"],
    });
    assert.equal(out.result.ok, false, type);
    assert.equal(out.result.error, "admin_locked", type);
  }
  records = center.read();
  assert.equal(Object.keys(records).filter((key) => key.startsWith("role:")).length, 0);

  const created = await submit(center, {
    type: "access.createRole",
    role_id: "role_team_lead",
    session_id: "sess_admin",
    name: "Team Lead",
    permissions: grantsOf("calls.take", "calls.transfer", "calls.see_all", "calls.listen"),
  });
  assert.equal(created.result.ok, true);
  const role = created.result.role;
  assert.match(role.id, /^role_team_lead$/);
  assert.equal(role.built_in, false);
  assert.equal(role.version, 1);
  assert.equal(role.created_at, iso(NOW));
  assert.deepEqual(role.permissions, [
    "call:own",
    "agent:own",
    "outcome:own",
    "state:full",
    "call:transfer",
    "call:bring_in",
    "call:listen",
    "recording:control",
    "callbacks:work",
  ]);
  records = center.read();
  assert.deepEqual(records[`role:${role.id}`], role);
  const audits = auditRows(records).filter((row) => row.action.startsWith("role."));
  assert.equal(audits.length, 1);
  assert.equal(audits[0].action, "role.created");
  assert.equal(audits[0].resource, role.id);
  assert.equal(audits[0].userId, "person_admin");
  assert.ok(auditRows(records).every((row) => !JSON.stringify(row).includes("hash-a")));
});

test("roles: permission choices refuse unknown, admin-only, texting and missing needs for every choice", async () => {
  const { center } = await open(baseRecords());
  const unknown = await submit(center, {
    type: "access.createRole",
    role_id: "role_unknown",
    session_id: "sess_admin",
    name: "Unknown",
    permissions: ["make:up"],
  });
  assert.equal(unknown.result.error, "unknown_permission");
  for (const permission of ["roles:manage", "users:manage", "audit:read", "texting:send", "clinicians:manage"]) {
    const out = await submit(center, {
      type: "access.createRole",
      role_id: "role_bad",
      session_id: "sess_admin",
      name: `Bad ${permission}`,
      permissions: [permission],
    });
    assert.equal(out.result.ok, false, permission);
    assert.equal(out.result.error, "permission_not_allowed", permission);
  }
  const choiceByKey = new Map(PERMISSION_CHOICES.map((choice) => [choice.key, choice]));
  for (const choice of PERMISSION_CHOICES) {
    for (const needKey of choice.needs) {
      const need = choiceByKey.get(needKey);
      // Supply every grant of this choice except one the needed choice grants.
      const granted = new Set(choice.grants);
      const missing = need.grants.find((name) => !granted.has(name));
      const withoutNeed = [...choice.grants].filter((name) => name !== missing);
      const out = await submit(center, {
        type: "access.createRole",
        role_id: "role_bad_choice",
        session_id: "sess_admin",
        name: `Needs ${choice.key} ${needKey}`,
        permissions: withoutNeed,
      });
      assert.equal(out.result.ok, false, `${choice.key} needs ${needKey}`);
      assert.equal(out.result.error, "missing_need", `${choice.key} needs ${needKey}`);
    }
  }
  // Role management is refused for every non-admin role, including a custom role.
  const made = await submit(center, {
    type: "access.createRole",
    role_id: "role_needs",
    session_id: "sess_admin",
    name: "Caller",
    permissions: grantsOf("calls.take"),
  });
  assert.equal(made.result.ok, true);
  const customPerson = person("person_custom", made.result.role.id, "agt_priya", { username: "custom.person" });
  const seeded = await open({
    ...center.read(),
    "person:person_custom": customPerson,
  });
  const signin = await seeded.center.submit({
    type: "access.signIn",
    username: "custom.person",
    verified: true,
    version: 1,
  });
  assert.equal(signin.result.ok, true);
  const customSession = { id: signin.result.session_id };
  for (const [sessionId, roleId] of [["sess_maya", "agent"], ["sess_luis", "supervisor"], [customSession.id, made.result.role.id]]) {
    const denied = await seeded.center.submit({
      type: "access.createRole",
      role_id: "role_caller",
      session_id: sessionId,
      name: `Denied ${roleId}`,
      permissions: grantsOf("calls.take"),
    });
    assert.equal(denied.result.denied, true, roleId);
    assert.equal(denied.result.reason, "role", roleId);
  }
});

test("roles: agent and supervisor change, preserve texting permissions, put back, and log added/removed", async () => {
  const { center } = await open(baseRecords());
  const changed = await submit(center, {
    type: "access.changeRole",
    session_id: "sess_admin",
    role_id: "supervisor",
    target_version: 0,
    name: "Floor Lead",
    permissions: grantsOf("calls.take", "calls.see_all"),
  });
  assert.equal(changed.result.ok, true);
  assert.equal(changed.result.role.version, 1);
  assert.equal(changed.result.role.name, "Floor Lead");
  assert.equal(changed.result.role.created_at, iso(NOW));
  // Non-choice texting permissions the supervisor held stay put.
  for (const texting of ["texting:read", "texting:send", "texting:assign", "texting:consent"]) {
    assert.ok(changed.result.role.permissions.includes(texting), texting);
  }
  assert.equal(changed.result.role.permissions.includes("call:listen"), false);
  let audits = auditRows(center.read()).filter((row) => row.action === "role.changed");
  assert.equal(audits.length, 1);
  assert.match(audits[0].detail, /removed/);
  assert.match(audits[0].detail, /call:listen/);
  assert.match(audits[0].detail, /call:coach/);
  assert.match(audits[0].detail, /renamed from Supervisor to Floor Lead/);
  // A stale version is refused when the role changed since it was read.
  const stale = await submit(center, {
    type: "access.changeRole",
    session_id: "sess_admin",
    role_id: "supervisor",
    target_version: 0,
    permissions: grantsOf("calls.take"),
  });
  assert.equal(stale.result.denied, true);
  assert.equal(stale.result.reason, "changed");

  const back = await submit(center, {
    type: "access.putBackRole",
    session_id: "sess_admin",
    role_id: "supervisor",
    target_version: 1,
  });
  assert.equal(back.result.ok, true);
  assert.equal(back.result.role.version, 2);
  assert.equal(back.result.role.name, "Supervisor");
  assert.ok(back.result.role.permissions.includes("call:listen"));
  assert.ok(back.result.role.permissions.includes("texting:send"));
  audits = auditRows(center.read()).filter((row) => row.action === "role.put_back");
  assert.equal(audits.length, 1);
  assert.match(audits[0].detail, /call:listen/);

  // Built-in roles cannot be deleted; custom roles have no put-back.
  const del = await submit(center, {
    type: "access.deleteRole",
    session_id: "sess_admin",
    role_id: "agent",
    target_version: 0,
  });
  assert.equal(del.result.error, "built_in_not_deletable");
  const custom = await submit(center, {
    type: "access.createRole",
    role_id: "role_denied",
    session_id: "sess_admin",
    name: "Helper",
    permissions: grantsOf("calls.take"),
  });
  const putBackCustom = await submit(center, {
    type: "access.putBackRole",
    session_id: "sess_admin",
    role_id: custom.result.role.id,
    target_version: 1,
  });
  assert.equal(putBackCustom.result.error, "not_built_in");
});

test("roles: custom roles change, delete is blocked while active people hold it and names are returned, restore needs a role", async () => {
  const { center, clock } = await open(baseRecords());
  const created = await submit(center, {
    type: "access.createRole",
    role_id: "role_helper",
    session_id: "sess_admin",
    name: "Billing",
    permissions: grantsOf("calls.take", "calls.see_all"),
  });
  const roleId = created.result.role.id;
  const added = await submit(center, {
    type: "access.addPerson",
    session_id: "sess_admin",
    username: "ana.billing",
    display_name: "Ana Billing",
    role: roleId,
    profile: "new",
    line_ids: ["q_intake"],
    ...CRED,
  });
  assert.equal(added.result.ok, true);
  const ana = added.result.people.find((row) => row.username === "ana.billing");
  const activeDelete = await submit(center, {
    type: "access.deleteRole",
    session_id: "sess_admin",
    role_id: roleId,
    target_version: 1,
  });
  assert.equal(activeDelete.result.ok, false);
  assert.equal(activeDelete.result.error, "role_in_use");
  assert.deepEqual(activeDelete.result.people, ["Ana Billing"]);

  await submit(center, {
    type: "access.removePerson",
    session_id: "sess_admin",
    person_id: ana.id,
  });
  const changed = await submit(center, {
    type: "access.changeRole",
    session_id: "sess_admin",
    role_id: roleId,
    target_version: 1,
    name: "Billing Team",
    permissions: grantsOf("calls.take", "calls.see_all", "calls.reports_view", "calls.reports_export"),
  });
  assert.equal(changed.result.ok, true);
  assert.equal(changed.result.role.version, 2);
  assert.ok(changed.result.role.permissions.includes("reports:export"));
  const deleted = await submit(center, {
    type: "access.deleteRole",
    session_id: "sess_admin",
    role_id: roleId,
    target_version: 2,
  });
  assert.equal(deleted.result.ok, true);
  assert.equal(center.read()[`role:${roleId}`], undefined);
  const audits = auditRows(center.read()).filter((row) => row.action === "role.deleted");
  assert.equal(audits.length, 1);
  assert.equal(audits[0].resource, roleId);

  // Restoring the inactive person requires a role now that theirs is gone.
  clock.now += 5000;
  const restoreNoRole = await submit(center, {
    type: "access.restorePerson",
    session_id: "sess_admin",
    person_id: ana.id,
    ...CRED,
  });
  assert.equal(restoreNoRole.result.ok, false);
  assert.equal(restoreNoRole.result.error, "role_required");
  const restoreWithRole = await submit(center, {
    type: "access.restorePerson",
    session_id: "sess_admin",
    person_id: ana.id,
    role: "agent",
    ...CRED,
  });
  assert.equal(restoreWithRole.result.ok, true);
  assert.equal(restoreWithRole.result.people.find((row) => row.id === ana.id).role, "agent");
});

test("roles: names are validated and audit rows keep the role name from event time", async () => {
  const { center } = await open(baseRecords());
  const longName = "A".repeat(61);
  const refused = await submit(center, {
    type: "access.createRole",
    role_id: "role_bad_name",
    session_id: "sess_admin",
    name: `Bad\nName`,
    permissions: grantsOf("calls.take"),
  });
  assert.equal(refused.result.ok, false);
  assert.equal(refused.result.error, "name_invalid");
  const tooLong = await submit(center, {
    type: "access.createRole",
    role_id: "role_bad_name",
    session_id: "sess_admin",
    name: longName,
    permissions: grantsOf("calls.take"),
  });
  assert.equal(tooLong.result.ok, false);
  assert.equal(tooLong.result.error, "name_too_long");
  const noLetter = await submit(center, {
    type: "access.createRole",
    role_id: "role_bad_name",
    session_id: "sess_admin",
    name: "+15551234567",
    permissions: grantsOf("calls.take"),
  });
  assert.equal(noLetter.result.ok, false);
  assert.equal(noLetter.result.error, "name_invalid");
  assert.equal(auditRows(center.read()).some((row) => row.action === "role.created"), false);

  const created = await submit(center, {
    type: "access.createRole",
    role_id: "role_claims",
    session_id: "sess_admin",
    name: "  Claims: Desk  ",
    permissions: grantsOf("calls.take"),
  });
  assert.equal(created.result.ok, true);
  assert.equal(created.result.role.name, "Claims: Desk");
  const permissionsCount = created.result.role.permissions.length;
  const roleId = created.result.role.id;
  const createdAudit = auditRows(center.read()).find((row) => row.action === "role.created");
  assert.match(createdAudit.detail, /"Claims: Desk"/);
  assert.equal(
    activityFor("role.created", createdAudit).sentence,
    `Created role Claims: Desk with ${permissionsCount} permissions`,
  );

  const added = await submit(center, {
    type: "access.addPerson",
    session_id: "sess_admin",
    username: "ana.claims",
    display_name: "Ana Claims",
    role: roleId,
    profile: "new",
    line_ids: ["q_intake"],
    ...CRED,
  });
  assert.equal(added.result.ok, true);
  const ana = added.result.people.find((row) => row.username === "ana.claims");
  const names = new Map([[ana.id, "Ana Claims"]]);
  const createdUser = () =>
    auditRows(center.read()).find(
      (row) => row.action === "user.created" && row.resource === ana.id,
    );
  assert.match(createdUser().detail, /"Claims: Desk"/);
  assert.equal(
    activityFor("user.created", createdUser(), { names }).sentence,
    "Added Ana Claims as a Claims: Desk",
  );

  const renamed = await submit(center, {
    type: "access.changeRole",
    session_id: "sess_admin",
    role_id: roleId,
    target_version: 1,
    name: "Claims to Billing: Desk",
    permissions: grantsOf("calls.take"),
  });
  assert.equal(renamed.result.ok, true);
  assert.equal(renamed.result.role.name, "Claims to Billing: Desk");
  const renamedAudit = auditRows(center.read())
    .filter((row) => row.action === "role.changed")
    .at(-1);
  assert.equal(
    activityFor("role.changed", renamedAudit).sentence,
    "Changed role Claims to Billing: Desk (renamed from Claims: Desk)",
  );
  // Earlier rows still show the name written when they happened.
  assert.equal(
    activityFor("role.created", createdAudit).sentence,
    `Created role Claims: Desk with ${permissionsCount} permissions`,
  );
  assert.equal(
    activityFor("user.created", createdUser(), { names }).sentence,
    "Added Ana Claims as a Claims: Desk",
  );

  const badRename = await submit(center, {
    type: "access.changeRole",
    session_id: "sess_admin",
    role_id: roleId,
    target_version: 2,
    name: "One\nTwo",
    permissions: grantsOf("calls.take"),
  });
  assert.equal(badRename.result.ok, false);
  assert.equal(badRename.result.error, "name_invalid");
  const longRename = await submit(center, {
    type: "access.changeRole",
    session_id: "sess_admin",
    role_id: roleId,
    target_version: 2,
    name: longName,
    permissions: grantsOf("calls.take"),
  });
  assert.equal(longRename.result.ok, false);
  assert.equal(longRename.result.error, "name_too_long");
  assert.equal(center.read()[`role:${roleId}`].version, 2);

  const moved = await submit(center, {
    type: "access.setRole",
    session_id: "sess_admin",
    person_id: ana.id,
    role: "agent",
  });
  assert.equal(moved.result.ok, true);
  const roleChanged = () =>
    auditRows(center.read()).find(
      (row) => row.action === "user.role_changed" && row.resource === ana.id,
    );
  assert.equal(
    activityFor("user.role_changed", roleChanged(), { names }).sentence,
    "Changed Ana Claims's role from Claims to Billing: Desk to Agent",
  );

  await submit(center, {
    type: "access.removePerson",
    session_id: "sess_admin",
    person_id: ana.id,
  });
  const restored = await submit(center, {
    type: "access.restorePerson",
    session_id: "sess_admin",
    person_id: ana.id,
    role: roleId,
    ...CRED,
  });
  assert.equal(restored.result.ok, true);
  const restoredAudit = auditRows(center.read())
    .filter((row) => row.action === "user.restored" && row.resource === ana.id)
    .at(-1);
  assert.equal(
    activityFor("user.restored", restoredAudit, { names }).sentence,
    "Let Ana Claims back in as a Claims to Billing: Desk",
  );
  await submit(center, {
    type: "access.removePerson",
    session_id: "sess_admin",
    person_id: ana.id,
  });

  const renamedAgain = await submit(center, {
    type: "access.changeRole",
    session_id: "sess_admin",
    role_id: roleId,
    target_version: 2,
    name: "Final: Name",
    permissions: grantsOf("calls.take"),
  });
  assert.equal(renamedAgain.result.ok, true);
  assert.equal(
    activityFor("user.role_changed", roleChanged(), { names }).sentence,
    "Changed Ana Claims's role from Claims to Billing: Desk to Agent",
  );
  assert.equal(
    activityFor("user.restored", restoredAudit, { names }).sentence,
    "Let Ana Claims back in as a Claims to Billing: Desk",
  );
  const deleted = await submit(center, {
    type: "access.deleteRole",
    session_id: "sess_admin",
    role_id: roleId,
    target_version: 3,
  });
  assert.equal(deleted.result.ok, true);
  const deletedAudit = auditRows(center.read()).find((row) => row.action === "role.deleted");
  assert.equal(activityFor("role.deleted", deletedAudit).sentence, "Deleted role Final: Name");
  assert.equal(
    activityFor("role.created", createdAudit).sentence,
    `Created role Claims: Desk with ${permissionsCount} permissions`,
  );
});

test("roles: two admins changing one role from the same version: the second is refused stale", async () => {
  const records = baseRecords();
  records["person:person_second"] = person("person_second", "admin");
  records["session:sess_second"] = session("sess_second", "person_second");
  const { center } = await open(records);
  const first = await submit(center, {
    type: "access.changeRole",
    session_id: "sess_admin",
    role_id: "agent",
    target_version: 0,
    permissions: grantsOf("calls.take"),
  });
  assert.equal(first.result.ok, true);
  assert.equal(first.result.role.version, 1);
  const second = await submit(center, {
    type: "access.changeRole",
    session_id: "sess_second",
    role_id: "agent",
    target_version: 0,
    permissions: grantsOf("calls.take", "calls.see_all"),
  });
  assert.equal(second.result.denied, true);
  assert.equal(second.result.reason, "changed");
  const stored = center.read()["role:agent"];
  assert.equal(stored.version, 1);
  assert.deepEqual(stored.permissions, ["call:own", "agent:own", "outcome:own", "texting:read", "texting:send", "recording:control", "callbacks:work"]);
  // A caller that forgets the version is refused too.
  const noVersion = await submit(center, {
    type: "access.changeRole",
    session_id: "sess_admin",
    role_id: "agent",
    permissions: grantsOf("calls.take"),
  });
  assert.equal(noVersion.result.denied, true);
  assert.equal(noVersion.result.reason, "changed");
});

test("roles: changed during listening drops supervision from the call and pushes refresh", async () => {
  const records = baseRecords();
  records["call:call_live"] = call("call_live", {
    state: "bridged",
    agent_id: "agt_maya",
    offered_agent_id: "agt_maya",
    connected_at: iso(NOW - 4000),
  });
  records["call:call_live"].listen = ["agt_luis"];
  records["call:call_live"].present_agents = ["agt_luis"];
  const { center, store } = await open(records);
  const changed = await submit(center, {
    type: "access.changeRole",
    session_id: "sess_admin",
    role_id: "supervisor",
    target_version: 0,
    permissions: grantsOf("calls.take", "calls.see_all"),
  });
  assert.equal(changed.result.ok, true);
  assert.deepEqual(changed.result.dropped_supervision_ids, ["agt_luis"]);
  const saved = await store.load();
  assert.deepEqual(saved.records["call:call_live"].listen, []);
  assert.equal(saved.records["call:call_live"].agent_id, "agt_maya");
  assert.equal(saved.records["call:call_live"].state, "bridged");
  const push = saved.records[changed.commandIds?.[0] ?? ""] ?? null;
  // The command is saved in the outbox as a local pushAccess command.
  const rows = Object.values(saved.records).filter((row) => row?.command === "pushAccess" || row?.params?.type === "pushAccess");
  assert.ok(rows.some((row) => row.params?.type === "pushAccess" && row.params.changed.includes("person_luis")));
});

test("roles: moving a coaching person to a listen-only role drops supervision for the lost right", async () => {
  const records = baseRecords();
  records["call:call_live"] = call("call_live", {
    state: "bridged",
    agent_id: "agt_maya",
    offered_agent_id: "agt_maya",
    connected_at: iso(NOW - 4000),
  });
  records["call:call_live"].coach = [{ by: "agt_luis", to: ["agt_maya"] }];
  records["call:call_live"].present_agents = ["agt_luis"];
  const { center, store } = await open(records);
  const listenOnly = await submit(center, {
    type: "access.createRole",
    session_id: "sess_admin",
    role_id: "role_listen_only",
    name: "Listen Only",
    permissions: grantsOf("calls.see_all", "calls.listen"),
  });
  assert.equal(listenOnly.result.ok, true);
  const moved = await submit(center, {
    type: "access.setRole",
    session_id: "sess_admin",
    person_id: "person_luis",
    role: "role_listen_only",
  });
  assert.equal(moved.result.ok, true);
  assert.deepEqual(moved.result.dropped_supervision_ids, ["agt_luis"]);
  const saved = await store.load();
  const droppedCall = saved.records["call:call_live"];
  assert.equal(
    (droppedCall.coach ?? []).some((item) => item?.by === "agt_luis"),
    false,
  );
  assert.equal((droppedCall.present_agents ?? []).includes("agt_luis"), false);
  assert.equal(droppedCall.agent_id, "agt_maya");
  assert.equal(droppedCall.state, "bridged");
});

test("roles: changed during ringing withdraws the offer, sets the person Offline, and never re-offers or lets them answer", async () => {
  const records = baseRecords();
  records["call:call_ring"] = call("call_ring", {
    state: "agent_ringing",
    agent_id: "agt_maya",
    offered_agent_id: "agt_maya",
    offer_expires_at: iso(NOW + 20000),
  });
  const { center, store } = await open(records);
  const changed = await submit(center, {
    type: "access.changeRole",
    session_id: "sess_admin",
    role_id: "agent",
    target_version: 0,
    permissions: grantsOf("calls.transfer", "calls.transfer_outside"),
  });
  assert.equal(changed.result.ok, false);
  assert.equal(changed.result.error, "missing_need");
  const withoutCalls = await submit(center, {
    type: "access.changeRole",
    session_id: "sess_admin",
    role_id: "agent",
    target_version: 0,
    permissions: grantsOf("setup.settings"),
  });
  assert.equal(withoutCalls.result.ok, true);
  assert.ok(withoutCalls.result.stopped_offer_ids.includes("call_ring"));
  const saved = await store.load();
  const ring = saved.records["call:call_ring"];
  assert.equal(ring.offered_agent_id, null);
  assert.equal(ring.agent_id, null);
  assert.ok(["queued", "ended"].includes(ring.state));
  assert.equal(saved.records["agent:agt_maya"].status, "Offline");
  // Answering is refused after the role change, not just hidden in the page.
  const answer = await submit(center, {
    type: "call.answerQueued",
    session_id: "sess_maya",
    callId: "call_ring",
    agentId: "agt_maya",
  });
  assert.equal(answer.result.denied, true);
  // The permission check reads the role record in the same turn.
  const auth = authorize(saved.records, {
    type: "call.setAgentStatus",
    session_id: "sess_maya",
    agentId: "agt_maya",
    status: "Available",
  }, NOW);
  assert.equal(auth.allow, false);
  assert.equal(auth.reason, "role");
});

test("roles: changed during a live call or wrap-up never cuts the call and lets it finish", async () => {
  const records = baseRecords();
  records["agent:agt_priya"] = agent("agt_priya");
  records["person:person_priya"] = person("person_priya", "agent", "agt_priya");
  records["session:sess_priya"] = session("sess_priya", "person_priya");
  records["call:call_live"] = call("call_live", {
    state: "bridged",
    agent_id: "agt_maya",
    offered_agent_id: "agt_maya",
    connected_at: iso(NOW - 4000),
  });
  records["call:call_wrap"] = call("call_wrap", {
    state: "ended",
    agent_id: "agt_priya",
    offered_agent_id: "agt_priya",
    connected_at: iso(NOW - 9000),
    ended_at: iso(NOW - 1000),
    disposition: null,
  });
  await open(records).then(async ({ center }) => {
    // Change the agent role to drop calls; Maya is on a call, Luis is in wrap-up.
    const changed = await submit(center, {
      type: "access.changeRole",
      session_id: "sess_admin",
      role_id: "agent",
      target_version: 0,
      permissions: grantsOf("setup.settings"),
    });
    assert.equal(changed.result.ok, true, JSON.stringify(changed.result));
    const after = center.read();
    assert.equal(after["call:call_live"].state, "bridged");
    assert.equal(after["call:call_live"].agent_id, "agt_maya");
    assert.equal(after["call:call_wrap"].state, "ended");
    assert.equal(after["call:call_wrap"].agent_id, "agt_priya");
    assert.equal(after["agent:agt_maya"].status, "Busy");

    // The live call may still be hung up and its wrap-up finished.
    const hangup = authorize(after, {
      type: "call.hangup",
      session_id: "sess_maya",
      callId: "call_live",
    }, NOW);
    assert.equal(hangup.allow, true);
    const wrapHangup = authorize(after, {
      type: "call.dispose",
      session_id: "sess_priya",
      callId: "call_wrap",
      disposition: "Resolved",
    }, NOW);
    assert.equal(wrapHangup.allow, true);
    // Once the call is finished and gone, ordinary call rights are refused.
    const done = { ...after };
    delete done["call:call_wrap"];
    done["history:call_wrap"] = {
      id: "call_wrap",
      call: { ...after["call:call_wrap"], disposition: "Resolved" },
      legs: [],
      finishedAt: NOW,
    };
    const refused = authorize(done, {
      type: "call.hold",
      session_id: "sess_priya",
      callId: "call_wrap",
    }, NOW);
    assert.equal(refused.allow, false);
    assert.equal(refused.reason, "role");
  });
});

test("roles: someone who loses call:own during a call finishes wrap-up then stays Offline and gets no offer", async () => {
  const records = baseRecords();
  records["agent:agt_luis"].status = "Away";
  records["call:call_live"] = call("call_live", {
    state: "bridged",
    agent_id: "agt_maya",
    offered_agent_id: "agt_maya",
    connected_at: iso(NOW - 4000),
  });
  records["callback:cb_new"] = {
    id: "cb_new",
    phone: "+12125550144",
    name: "Sam Callback",
    reason: "Asked for a callback",
    queue_id: "q_intake",
    line_id: "q_intake",
    skill: "intake",
    status: "pending",
    source: "caller_menu",
    order_since: iso(NOW - 2000),
    waiting_since: iso(NOW - 2000),
    offered_agent_id: null,
    offer_expires_at: null,
    agent_id: null,
    created_at: iso(NOW - 2000),
    updated_at: iso(NOW - 2000),
  };
  const { center } = await open(records);
  const changed = await submit(center, {
    type: "access.changeRole",
    session_id: "sess_admin",
    role_id: "agent",
    target_version: 0,
    permissions: grantsOf("setup.settings"),
  });
  assert.equal(changed.result.ok, true, JSON.stringify(changed.result));
  assert.equal(center.read()["call:call_live"].state, "bridged");
  assert.equal(center.read()["agent:agt_maya"].status, "Busy");
  assert.equal(center.read()["agent:agt_maya"].pending_status, "Offline");

  const hungUp = await submit(center, {
    type: "call.hangup",
    session_id: "sess_maya",
    callId: "call_live",
  });
  assert.equal(hungUp.result.denied, undefined, JSON.stringify(hungUp.result));
  const ended = Object.values(center.read()).find(
    (row) => row && row.id === "call_live" && row.state === "ended",
  );
  assert.ok(ended, "call ended after hang up");
  assert.equal(center.read()["agent:agt_maya"].status, "Busy");

  const disposed = await submit(center, {
    type: "call.dispose",
    session_id: "sess_maya",
    callId: "call_live",
    disposition: "Resolved",
  });
  assert.equal(disposed.result.denied, undefined, JSON.stringify(disposed.result));
  const after = center.read();
  assert.equal(after["agent:agt_maya"].status, "Offline");
  assert.equal(after["agent:agt_maya"].pending_status, null);

  const arrived = await submit(center, {
    type: "call.enqueueInbound",
    session_id: "sess_admin",
    input: {
      caller_number: "+12125550100",
      destination_number: "+12028675300",
      queue_id: "q_intake",
    },
  });
  assert.equal(arrived.result.denied, undefined, JSON.stringify(arrived.result));
  const finalRecords = center.read();
  const newCall = Object.values(finalRecords).find(
    (row) => row && typeof row === "object" && row.id && row.id !== "call_live" &&
      row.direction === "inbound" && row.state === "queued",
  );
  assert.ok(newCall, "new caller is queued");
  assert.equal(newCall.offered_agent_id, null);
  const callback = finalRecords["callback:cb_new"];
  assert.equal(callback.offered_agent_id, null);
});

test("roles: every active person with the role gets the new permissions on their next action", async () => {
  const { center } = await open(baseRecords());
  const made = await submit(center, {
    type: "access.createRole",
    role_id: "role_reports",
    session_id: "sess_admin",
    name: "Reports",
    permissions: grantsOf("calls.see_all", "setup.settings"),
  });
  const roleId = made.result.role.id;
  const set = await submit(center, {
    type: "access.setRole",
    session_id: "sess_admin",
    person_id: "person_maya",
    role: roleId,
  });
  assert.equal(set.result.ok, true);
  let state = center.read();
  let session = sessionRecord(state, "sess_maya");
  assert.equal(session.role_name, "Reports");
  assert.ok(session.permissions.includes("state:full"));
  assert.equal(session.permissions.includes("call:own"), false);
  assert.equal(authorize(state, { type: "call.upsertAgent", session_id: "sess_maya" }, NOW).allow, true);
  assert.equal(authorize(state, { type: "call.hold", session_id: "sess_maya", callId: "call_x" }, NOW).allow, false);

  const changed = await submit(center, {
    type: "access.changeRole",
    session_id: "sess_admin",
    role_id: roleId,
    target_version: 1,
    name: "Reports",
    permissions: grantsOf("calls.take"),
  });
  assert.equal(changed.result.ok, true);
  state = center.read();
  session = sessionRecord(state, "sess_maya");
  assert.equal(session.permissions.includes("state:full"), false);
  assert.equal(session.permissions.includes("call:own"), true);
  assert.equal(authorize(state, { type: "call.upsertAgent", session_id: "sess_maya" }, NOW).allow, false);
  assert.equal(sessionRecord(state, "sess_luis").role_name, "Supervisor");
});
