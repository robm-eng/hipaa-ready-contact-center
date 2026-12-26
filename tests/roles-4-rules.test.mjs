import test from "node:test";
import assert from "node:assert/strict";
import {
  lineIdsFromSkills,
  lineStaffChangedRows,
  lineStaffUpdates,
  lineStaffWarnings,
  toggleStaffLine,
} from "../lib/line-staff.mjs";
import {
  hasPermission,
  permissionsForRole,
  STARTING_ROLES,
  PERMISSION_CHOICES,
  roleRecord,
  roleTakesCalls,
  roleNeedsStaff,
} from "../lib/access.mjs";
import { MemoryStore } from "../lib/center/store.mjs";
import { openCenter } from "../lib/center/center.mjs";
import { peoplePlans, guardedPlans, authorize, ACCESS_RULES } from "../lib/center/people.mjs";
import { activityFor } from "../lib/activity.mjs";
import { answerQuestion } from "../lib/center/questions.mjs";

const NOW = 1_700_000_000_000;
const iso = (ms) => new Date(ms).toISOString();
const HOUR = 60 * 60 * 1000;

const LINES = [
  { id: "q_intake", name: "General Support", skill: "intake" },
  { id: "q_triage", name: "Tier 2 Triage", skill: "triage" },
  { id: "q_referral", name: "Billing", skill: "referral" },
];

test("line-staff check boxes: toggle, changes, and warning when a line has nobody left", () => {
  const before = [
    { key: "staff_a", name: "Dana Frontdesk", line_ids: ["q_intake", "q_triage"] },
    { key: "staff_b", name: "Owen Brooks", line_ids: ["q_referral"] },
  ];
  assert.deepEqual(
    lineIdsFromSkills(
      [{ skill: "triage", proficiency: 5 }, { skill: "unknown", proficiency: 9 }],
      LINES,
    ),
    ["q_triage"],
  );
  assert.deepEqual(
    lineIdsFromSkills(["intake", "referral"], LINES),
    ["q_intake", "q_referral"],
  );

  let draft = toggleStaffLine(before, "staff_a", "q_triage");
  assert.deepEqual(draft[0].line_ids, ["q_intake"]);
  assert.deepEqual(lineStaffChangedRows(before, draft).map((row) => row.key), ["staff_a"]);
  assert.deepEqual(lineStaffUpdates(before, draft), [
    { key: "staff_a", line_ids: ["q_intake"], started_line_ids: ["q_intake", "q_triage"] },
  ]);
  const warnings = lineStaffWarnings(before, draft, LINES);
  assert.deepEqual(warnings, ["Nobody will answer Tier 2 Triage"]);
  // The save is still allowed: the warning is a confirmation, not a block.
  assert.equal(lineStaffUpdates(before, draft).length, 1);

  // An empty line that was already empty does not warn again.
  const alreadyEmpty = [
    { key: "staff_a", name: "Dana Frontdesk", line_ids: ["q_intake"] },
    { key: "staff_b", name: "Owen Brooks", line_ids: ["q_referral"] },
  ];
  assert.deepEqual(lineStaffWarnings(alreadyEmpty, alreadyEmpty, LINES), []);

  // Tick a line back on: no warning, one change.
  draft = toggleStaffLine(draft, "staff_a", "q_triage");
  assert.deepEqual(lineStaffUpdates(before, draft), []);
  assert.deepEqual(lineStaffWarnings(before, draft, LINES), []);

  // Adding the last person to an empty line is not a removal and never warns.
  draft = toggleStaffLine(draft, "staff_b", "q_intake");
  assert.deepEqual(lineStaffWarnings(before, draft, LINES), []);
});

const grantsOf = (...keys) => [
  ...new Set(
    keys.flatMap((key) => PERMISSION_CHOICES.find((choice) => choice.key === key)?.grants ?? [key]),
  ),
];

function madeRole(id, name, keys) {
  return {
    id,
    name,
    permissions: grantsOf(...keys),
    built_in: false,
    version: 1,
    created_at: iso(NOW - 10000),
    updated_at: iso(NOW - 10000),
  };
}

const FRONT_DESK = madeRole("role_front_desk_lead", "Front desk lead", [
  "calls.take",
  "calls.see_all",
  "calls.listen",
]);
const LINE_COORDINATOR = madeRole("role_line_coordinator", "Line coordinator", [
  "calls.take",
  "calls.see_all",
  "setup.lines",
]);

const ROLES = [
  { key: "agent", id: "agent", name: "Agent" },
  { key: "supervisor", id: "supervisor", name: "Supervisor" },
  { key: "admin", id: "admin", name: "Admin" },
  { key: "lead", id: FRONT_DESK.id, name: FRONT_DESK.name },
  { key: "lines", id: LINE_COORDINATOR.id, name: LINE_COORDINATOR.name },
];
const ROLE_RECORDS = [FRONT_DESK, LINE_COORDINATOR];

function personFor(role) {
  return {
    id: `person_${role.key}`,
    username: `${role.key}.person`,
    display_name: `${role.name} Person`,
    role: role.id,
    staff_id: `agt_${role.key}`,
    active: true,
    password_hash: "hash",
    password_salt: "salt",
    must_change_password: false,
    auth_source: "password",
    version: 1,
    created_at: iso(NOW - 10000),
    updated_at: iso(NOW - 10000),
  };
}

function baseRecords() {
  const records = {
    settings: { autoRing: false, softphone: false, mode: "demo" },
    "queue:q_intake": { id: "q_intake", name: "General Support", skill: "intake", priority: 5 },
    "queue:q_triage": { id: "q_triage", name: "Tier 2 Triage", skill: "triage", priority: 8 },
    "queue:q_referral": { id: "q_referral", name: "Billing", skill: "referral", priority: 3 },
    "call:call_live": {
      id: "call_live",
      direction: "inbound",
      state: "bridged",
      agent_id: "agt_agent",
      queue_entered_at: iso(NOW - 5000),
      connected_at: iso(NOW - 4000),
      parts: [{ id: "part_1", agent_id: "agt_agent", name: "Agent Person", role: "owner" }],
    },
    "history:call_done": {
      id: "call_done",
      call: {
        id: "call_done",
        state: "ended",
        agent_id: "agt_lead",
        parts: [{ id: "part_lead", agent_id: "agt_lead", name: "Front desk lead Person", role: "owner" }],
      },
      legs: [],
      finishedAt: NOW - 1000,
    },
  };
  for (const role of ROLE_RECORDS) records[`role:${role.id}`] = role;
  for (const role of ROLES) {
    records[`person:person_${role.key}`] = personFor(role);
    records[`session:sess_${role.key}`] = {
      id: `sess_${role.key}`,
      user_id: `person_${role.key}`,
      created_at: iso(NOW - 5000),
      expires_at: iso(NOW + 12 * HOUR),
      idle_at: iso(NOW),
      revoked_at: null,
    };
    records[`agent:agt_${role.key}`] = {
      id: `agt_${role.key}`,
      kind: "agent",
      display_name: `${role.name} Person`,
      role_label: "Coordinator",
      skills: [{ skill: "intake", proficiency: 5 }],
      status: "Available",
      endpoint_type: "pstn",
      endpoint_value: "+15555550100",
    };
  }
  return records;
}

test("C2 and C3 server rules follow role rights for every starting role and made-up roles", () => {
  const state = baseRecords();
  for (const role of ROLES) {
    const permissions = permissionsForRole(ROLE_RECORDS, role.id);
    const rename = authorize(
      state,
      {
        type: "access.renamePerson",
        session_id: `sess_${role.key}`,
        person_id: "person_lead",
        target_version: 1,
        display_name: "Dana Reed",
        username: "dana.reed",
      },
      NOW,
    );
    const expectedRename = hasPermission(permissions, "users:manage");
    assert.equal(rename.allow, expectedRename, `rename ${role.id}`);
    if (!expectedRename) assert.equal(rename.reason, "role", `rename ${role.id} reason`);

    const lines = authorize(
      state,
      {
        type: "lines.staffChanged",
        session_id: `sess_${role.key}`,
        updates: [{ staff_id: "agt_agent", line_ids: ["q_triage"] }],
      },
      NOW,
    );
    const expectedLines = hasPermission(permissions, "lines:manage");
    assert.equal(lines.allow, expectedLines, `lines ${role.id}`);
    if (!expectedLines) assert.equal(lines.reason, "role", `lines ${role.id} reason`);
  }
  assert.ok(ACCESS_RULES["access.renamePerson"]);
  assert.equal(ACCESS_RULES["access.renamePerson"].action, "users:manage");
  assert.equal(ACCESS_RULES["lines.staffChanged"].action, "lines:manage");
});

test("C2 rename updates person and staff profile, keeps sign-in alive, and leaves finished calls alone", async () => {
  const store = new MemoryStore({ records: baseRecords() });
  const center = await openCenter({
    store,
    plans: guardedPlans(peoplePlans()),
    clock: () => NOW,
  });
  const denied = await center.submit({
    type: "access.renamePerson",
    session_id: "sess_supervisor",
    person_id: "person_lead",
    target_version: 1,
    display_name: "Dana Reed",
    username: "dana.reed",
  });
  assert.equal(denied.result.ok, false);
  assert.equal(denied.result.denied, true);

  const stale = await center.submit({
    type: "access.renamePerson",
    session_id: "sess_admin",
    person_id: "person_lead",
    target_version: 0,
    display_name: "Dana Reed",
    username: "dana.reed",
  });
  assert.equal(stale.result.ok, false);
  assert.equal(stale.result.denied, true);
  assert.equal(stale.result.reason, "changed");

  const taken = await center.submit({
    type: "access.renamePerson",
    session_id: "sess_admin",
    person_id: "person_lead",
    target_version: 1,
    display_name: "Dana Reed",
    username: "agent.person",
  });
  assert.equal(taken.result.ok, false);
  assert.equal(taken.result.error, "username_taken");

  const ok = await center.submit({
    type: "access.renamePerson",
    session_id: "sess_admin",
    person_id: "person_lead",
    target_version: 1,
    display_name: "Dana Reed",
    username: "dana.reed",
  });
  assert.equal(ok.result.ok, true, JSON.stringify(ok.result));
  const records = center.read();
  const person = records["person:person_lead"];
  assert.equal(person.display_name, "Dana Reed");
  assert.equal(person.username, "dana.reed");
  assert.equal(person.version, 2);
  assert.equal(records["agent:agt_lead"].display_name, "Dana Reed");
  assert.equal(records["session:sess_lead"].revoked_at, null);
  // Finished calls keep the saved name on their parts.
  assert.equal(records["history:call_done"].call.parts[0].name, "Front desk lead Person");
  const audit = Object.values(records).find(
    (row) => row?.audit?.action === "user.renamed",
  );
  assert.ok(audit, "user.renamed audit");
  assert.equal(audit.audit.userId, "person_admin");
  assert.equal(audit.audit.resource, "person_lead");
  assert.equal(
    activityFor("user.renamed", audit.audit).sentence,
    "Changed Front desk lead Person's name to Dana Reed and username from lead.person to dana.reed",
  );
  // The renamed person's existing session still works for their own actions.
  const after = await center.submit({
    type: "access.renamePerson",
    session_id: "sess_lead",
    person_id: "person_agent",
    target_version: 1,
    display_name: "Nope",
    username: "nope",
  });
  assert.equal(after.result.ok, false);
  assert.equal(after.result.denied, true);
});

test("C3 lines staff changes only profile skills, audits once, and never touches a live call", async () => {
  const store = new MemoryStore({ records: baseRecords() });
  const center = await openCenter({
    store,
    plans: guardedPlans(peoplePlans()),
    clock: () => NOW,
  });
  const refused = await center.submit({
    type: "lines.staffChanged",
    session_id: "sess_agent",
    updates: [{ staff_id: "agt_agent", line_ids: ["q_triage"] }],
  });
  assert.equal(refused.result.ok, false);
  assert.equal(refused.result.denied, true);

  const callBefore = JSON.stringify(center.read()["call:call_live"]);
  const ok = await center.submit({
    type: "lines.staffChanged",
    session_id: "sess_supervisor",
    updates: [
      { staff_id: "agt_agent", line_ids: ["q_triage"] },
      { staff_id: "agt_lead", line_ids: ["q_referral"] },
    ],
  });
  assert.equal(ok.result.ok, true, JSON.stringify(ok.result));
  assert.equal(ok.result.changed, 2);
  const records = center.read();
  assert.deepEqual(records["agent:agt_agent"].skills, [{ skill: "triage", proficiency: 5 }]);
  assert.deepEqual(records["agent:agt_lead"].skills, [{ skill: "referral", proficiency: 5 }]);
  assert.equal(JSON.stringify(records["call:call_live"]), callBefore);
  const auditSentences = () =>
    Object.values(center.read())
      .filter((row) => row?.audit?.action === "lines.staff_changed")
      .map((row) => activityFor("lines.staff_changed", row.audit).sentence);
  const audits = Object.values(records).filter(
    (row) => row?.audit?.action === "lines.staff_changed",
  );
  assert.equal(audits.length, 2);
  for (const audit of audits) assert.equal(audit.audit.userId, "person_supervisor");
  assert.deepEqual(
    auditSentences().sort(),
    [
      "Changed Agent Person's lines: added Tier 2 Triage; removed General Support",
      "Changed Front desk lead Person's lines: added Billing; removed General Support",
    ].sort(),
  );

  const unknown = await center.submit({
    type: "lines.staffChanged",
    session_id: "sess_supervisor",
    updates: [{ staff_id: "agt_agent", line_ids: ["q_missing"] }],
  });
  assert.equal(unknown.result.ok, false);
  assert.equal(unknown.result.error, "line_not_found");

  const empty = await center.submit({
    type: "lines.staffChanged",
    session_id: "sess_supervisor",
    updates: [{ staff_id: "agt_agent", line_ids: [] }],
  });
  assert.equal(empty.result.ok, true);
  assert.deepEqual(center.read()["agent:agt_agent"].skills, []);
  assert.equal(
    auditSentences().at(-1),
    "Changed Agent Person's lines: removed Tier 2 Triage",
  );

  // Started-from lines must match what is saved; otherwise nothing is saved.
  const stale = await center.submit({
    type: "lines.staffChanged",
    session_id: "sess_supervisor",
    updates: [{ staff_id: "agt_agent", line_ids: ["q_referral"], started_line_ids: ["q_intake"] }],
  });
  assert.equal(stale.result.ok, false);
  assert.equal(stale.result.error, "changed");
  assert.deepEqual(center.read()["agent:agt_agent"].skills, []);
  const fresh = await center.submit({
    type: "lines.staffChanged",
    session_id: "sess_supervisor",
    updates: [{ staff_id: "agt_agent", line_ids: ["q_referral"], started_line_ids: [] }],
  });
  assert.equal(fresh.result.ok, true, JSON.stringify(fresh.result));
  assert.deepEqual(center.read()["agent:agt_agent"].skills, [{ skill: "referral", proficiency: 5 }]);
  assert.equal(
    auditSentences().at(-1),
    "Changed Agent Person's lines: added Billing",
  );
});

test("C1 takes calls follows role rights; activity wording for rename and lines", () => {
  for (const role of STARTING_ROLES) {
    const record = roleRecord(STARTING_ROLES, role.id);
    assert.equal(
      roleTakesCalls(record),
      role.permissions.includes("call:own"),
      `takes calls ${role.id}`,
    );
    assert.equal(
      roleNeedsStaff(record),
      role.permissions.includes("call:own") && !role.permissions.includes("state:full"),
      `needs staff ${role.id}`,
    );
  }
  assert.equal(roleTakesCalls(FRONT_DESK), true);
  assert.equal(roleNeedsStaff(FRONT_DESK), false);
  assert.equal(roleTakesCalls(LINE_COORDINATOR), true);
  assert.equal(roleNeedsStaff(LINE_COORDINATOR), false);
  const noCalls = madeRole("role_reports_only", "Reports only", ["calls.see_all"]);
  assert.equal(roleTakesCalls(noCalls), false);
  assert.equal(roleNeedsStaff(noCalls), false);

  const names = new Map([
    ["person_lead", "Dana Reed"],
    ["person_admin", "Avery Admin"],
  ]);
  assert.equal(
    activityFor(
      "user.renamed",
      {
        resource: "person_lead",
        detail: 'Renamed "Maya Chan" to "Maya Chen"; username "maya.chan" to "maya.chen"',
      },
      { names },
    ).sentence,
    "Changed Maya Chan's name to Maya Chen and username from maya.chan to maya.chen",
  );
  assert.equal(
    activityFor(
      "user.renamed",
      { detail: 'Renamed "Maya Chan" to "Maya Chen"; username "maya.chen" to "maya.chen"' },
      { names },
    ).sentence,
    "Changed Maya Chan's name to Maya Chen",
  );
  assert.equal(
    activityFor(
      "user.renamed",
      { detail: 'Renamed "Maya Chen" to "Maya Chen"; username "maya.chan" to "maya.chen"' },
      { names },
    ).sentence,
    "Changed Maya Chen's username from maya.chan to maya.chen",
  );
  assert.equal(
    activityFor(
      "user.renamed",
      { resource: "person_lead", detail: "Renamed dana to dana.reed" },
      { names },
    ).sentence,
    "Changed Dana Reed's username from dana to dana.reed",
  );
  assert.equal(
    activityFor(
      "lines.staff_changed",
      {
        detail:
          'Changed "Maya Chen"\'s lines: added "Tier 2 Triage"; removed "General Support"',
      },
      { names },
    ).sentence,
    "Changed Maya Chen's lines: added Tier 2 Triage; removed General Support",
  );
  assert.deepEqual(
    activityFor("lines.staff_changed", {}, { names }),
    { type: "People", sentence: "Changed who answers which line" },
  );
});

test("line staff lists only active call-taking people with a staff profile when personal login is on", async () => {
  const prev = process.env.CC_PERSON_LOGIN;
  try {
    process.env.CC_PERSON_LOGIN = "0";
    const state = baseRecords();
    const reports = madeRole("role_reports_only", "Reports only", ["calls.see_all"]);
    state[`role:${reports.id}`] = reports;
    state["agent:agt_orphan"] = { ...state["agent:agt_agent"], id: "agt_orphan", display_name: "Orphan Agent" };
    state["person:person_removed"] = {
      ...personFor({ key: "removed", id: "agent", name: "Agent" }),
      id: "person_removed",
      username: "removed.person",
      staff_id: "agt_removed",
      active: false,
    };
    state["agent:agt_removed"] = { ...state["agent:agt_agent"], id: "agt_removed", display_name: "Removed Person" };
    state["person:person_reports"] = {
      ...personFor({ key: "reports", id: reports.id, name: "Reports only" }),
      id: "person_reports",
      username: "reports.person",
      role: reports.id,
      staff_id: "agt_reports",
    };
    state["agent:agt_reports"] = { ...state["agent:agt_agent"], id: "agt_reports", display_name: "Reports Person" };
    state["person:person_staffless"] = {
      ...personFor({ key: "staffless", id: "agent", name: "Agent" }),
      id: "person_staffless",
      username: "staffless.person",
      staff_id: "agt_missing",
    };
    const center = await openCenter({
      store: new MemoryStore({ records: state }),
      plans: guardedPlans(peoplePlans()),
      clock: () => NOW,
    });
    const off = await answerQuestion({ center }, "lineStaff", { viewer: { role: "admin" } });
    const offIds = off.people.map((person) => person.staff_id);
    assert.ok(offIds.includes("agt_orphan"), "login off lists every agent record");
    assert.ok(offIds.includes("agt_removed"), "login off lists removed people's staff records");
    const offSave = await center.submit({
      type: "lines.staffChanged",
      session_id: "sess_supervisor",
      updates: [{ staff_id: "agt_orphan", line_ids: ["q_triage"] }],
    });
    assert.equal(offSave.result.ok, true, "login off accepts any agent record");

    process.env.CC_PERSON_LOGIN = "1";
    const on = await answerQuestion({ center }, "lineStaff", { viewer: { role: "admin" } });
    const onIds = on.people.map((person) => person.staff_id);
    for (const id of ["agt_agent", "agt_supervisor", "agt_admin", "agt_lead", "agt_lines"]) {
      assert.ok(onIds.includes(id), `login on lists ${id}`);
    }
    for (const id of ["agt_orphan", "agt_removed", "agt_reports", "agt_missing"]) {
      assert.equal(onIds.includes(id), false, `login on hides ${id}`);
      const refused = await center.submit({
        type: "lines.staffChanged",
        session_id: "sess_supervisor",
        updates: [{ staff_id: id, line_ids: ["q_triage"] }],
      });
      assert.equal(refused.result.ok, false, `login on refuses ${id}`);
    }
    const allowed = await center.submit({
      type: "lines.staffChanged",
      session_id: "sess_supervisor",
      updates: [{ staff_id: "agt_agent", line_ids: ["q_triage"] }],
    });
    assert.equal(allowed.result.ok, true, "login on accepts a listed person");
  } finally {
    if (prev === undefined) delete process.env.CC_PERSON_LOGIN;
    else process.env.CC_PERSON_LOGIN = prev;
  }
});
