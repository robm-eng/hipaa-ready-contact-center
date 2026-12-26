import test from "node:test";
import assert from "node:assert/strict";
import {
  PERMISSION_CHOICES,
  STARTING_ROLES,
  NON_CHOICE_PERMISSIONS,
  checkedChoiceKeys,
  choiceGroups,
  permissionsFromChoices,
  roleChangeNotice,
  roleSummary,
  roleUseSummary,
  toggleChoice,
  toggleChoiceNote,
} from "../lib/roles.mjs";

const starting = (id) => STARTING_ROLES.find((role) => role.id === id);

test("role screen choices keep server labels and group order", () => {
  const groups = choiceGroups();
  assert.deepEqual(
    groups.map((group) => group.name),
    ["Calls", "Everyone's calls", "Setup"],
  );
  assert.deepEqual(
    groups.flatMap((group) => group.choices.map((choice) => choice.key)),
    PERMISSION_CHOICES.map((choice) => choice.key),
  );
  for (const group of groups) {
    for (const choice of group.choices) {
      assert.equal(choice.label, PERMISSION_CHOICES.find((item) => item.key === choice.key).label);
      assert.equal(choice.group, group.name);
    }
  }
});

test("checked choices come from full permission sets only", () => {
  assert.deepEqual(checkedChoiceKeys(starting("agent").permissions), [
    "calls.take",
    "calls.transfer",
    "calls.transfer_outside",
  ]);
  const supervisorKeys = checkedChoiceKeys(starting("supervisor").permissions);
  assert.ok(supervisorKeys.includes("calls.see_all"));
  assert.ok(supervisorKeys.includes("calls.listen"));
  assert.ok(supervisorKeys.includes("calls.coach"));
  assert.ok(supervisorKeys.includes("calls.join"));
  assert.ok(supervisorKeys.includes("calls.reports_view"));
  assert.ok(supervisorKeys.includes("calls.reports_export"));
  assert.ok(supervisorKeys.includes("setup.lines"));
  assert.equal(supervisorKeys.includes("calls.take"), true);
  assert.equal(supervisorKeys.includes("calls.recordings"), true);
  assert.equal(supervisorKeys.includes("calls.recording_manage"), false);
  assert.deepEqual(checkedChoiceKeys(["call:own"]), []);
  // Admin has all choices ticked.
  assert.equal(checkedChoiceKeys(starting("admin").permissions).length, PERMISSION_CHOICES.length);
});

test("ticking a choice ticks everything it needs, and the note says so", () => {
  let result = toggleChoice([], "calls.coach");
  assert.deepEqual(result.selected, ["calls.see_all", "calls.listen", "calls.coach"]);
  assert.deepEqual(result.added, ["calls.see_all", "calls.listen", "calls.coach"]);
  assert.deepEqual(result.removed, []);
  assert.equal(
    toggleChoiceNote(result, "calls.coach"),
    "Also ticks See everyone's calls, notes and history and Listen to live calls.",
  );

  result = toggleChoice([], "calls.transfer_outside");
  assert.deepEqual(result.selected, ["calls.take", "calls.transfer", "calls.transfer_outside"]);
  assert.equal(
    toggleChoiceNote(result, "calls.transfer_outside"),
    "Also ticks Take and make calls and Transfer and bring in colleagues.",
  );

  // A simple choice with no needs adds nothing else and has no note.
  result = toggleChoice([], "calls.take");
  assert.deepEqual(result.selected, ["calls.take"]);
  assert.equal(toggleChoiceNote(result, "calls.take"), "");
});

test("unticking a choice unticks everything that needs it, and the note says so", () => {
  const all = checkedChoiceKeys(starting("admin").permissions);
  let result = toggleChoice(all, "calls.listen");
  assert.equal(result.selected.includes("calls.listen"), false);
  assert.equal(result.selected.includes("calls.coach"), false);
  assert.equal(result.selected.includes("calls.join"), false);
  assert.ok(result.selected.includes("calls.see_all"));
  assert.deepEqual(result.removed, ["calls.listen", "calls.coach", "calls.join"]);
  assert.equal(
    toggleChoiceNote(result, "calls.listen"),
    "Also unticks Coach staff during a call and Join a live call.",
  );

  // Unticking a base choice removes its whole tree, transitively.
  result = toggleChoice(all, "calls.see_all");
  for (const key of [
    "calls.see_all",
    "calls.listen",
    "calls.coach",
    "calls.join",
    "calls.recordings",
    "calls.recording_manage",
    "calls.reports_view",
    "calls.reports_export",
    "setup.lines",
    "setup.routing",
  ]) {
    assert.equal(result.selected.includes(key), false, key);
  }
  assert.ok(result.selected.includes("calls.take"));
  assert.ok(result.selected.includes("setup.settings"));
  assert.ok(result.removed.length > 1);
  assert.match(toggleChoiceNote(result, "calls.see_all"), /^Also unticks .+\.$/);

  result = toggleChoice(all, "calls.take");
  assert.equal(result.selected.includes("calls.take"), false);
  assert.equal(result.selected.includes("calls.transfer"), false);
  assert.equal(result.selected.includes("calls.transfer_outside"), false);
});

test("permissions from choices keep starting non-choice rights and round trip", () => {
  for (const id of ["agent", "supervisor"]) {
    const role = starting(id);
    const keys = checkedChoiceKeys(role.permissions);
    const preserve = role.permissions.filter((name) => NON_CHOICE_PERMISSIONS.has(name));
    assert.deepEqual(
      [...permissionsFromChoices(keys, { preserve })].sort(),
      [...role.permissions].sort(),
    );
  }
  const custom = permissionsFromChoices(["calls.take"]);
  assert.deepEqual(custom, [
    "call:own",
    "agent:own",
    "outcome:own",
    "recording:control",
    "callbacks:work",
  ]);
  assert.deepEqual(
    permissionsFromChoices(["calls.take"], { preserve: ["texting:read", "audit:read"] }),
    ["call:own", "agent:own", "outcome:own", "audit:read", "texting:read", "recording:control", "callbacks:work"],
  );
});

test("role summary is one plain line and Admin is locked", () => {
  assert.equal(
    roleSummary(starting("admin")),
    "Can do everything. This role can't be changed.",
  );
  assert.equal(roleSummary(starting("agent")), "Takes calls, transfers calls.");
  assert.equal(
    roleSummary({ id: "role_x", permissions: permissionsFromChoices(["calls.take", "calls.see_all"]) }),
    "Takes calls, sees everyone's calls.",
  );
  assert.equal(roleSummary({ id: "role_empty", permissions: [] }), "No permissions yet.");
});

test("change notice says how many people change and warns about live use", () => {
  const agent = starting("agent").permissions;
  const withoutCalls = agent.filter((name) => name !== "call:own");
  let notice = roleChangeNotice({
    oldPermissions: agent,
    newPermissions: withoutCalls,
    activeCount: 4,
    onCallCount: 1,
    usingListen: false,
    usingCoach: false,
    usingJoin: false,
  });
  assert.equal(notice.changeLine, "This changes what 4 people can do, starting with their next action.");
  assert.equal(notice.warnings.length, 1);
  assert.match(notice.warnings[0], /on a call now/);

  const supervisor = starting("supervisor").permissions;
  notice = roleChangeNotice({
    oldPermissions: supervisor,
    newPermissions: supervisor.filter(
      (name) => !["call:listen", "call:coach", "call:join", "call:own"].includes(name),
    ),
    activeCount: 2,
    onCallCount: 2,
    usingListen: true,
    usingCoach: true,
    usingJoin: true,
  });
  assert.equal(notice.changeLine, "This changes what 2 people can do, starting with their next action.");
  assert.equal(notice.warnings.length, 4);
  assert.ok(notice.warnings.some((line) => /listening/.test(line)));
  assert.ok(notice.warnings.some((line) => /coaching/.test(line)));
  assert.ok(notice.warnings.some((line) => /joining/.test(line)));
  assert.ok(notice.warnings.some((line) => /2 people with this role are on calls/.test(line)));

  // Same rights with a new name or no change: no change line.
  notice = roleChangeNotice({
    oldPermissions: supervisor,
    newPermissions: [...supervisor],
    activeCount: 4,
  });
  assert.equal(notice.changeLine, "");

  // No active people: no change line; keeping listen while removing coach
  // gives no warning for listen even when someone is listening.
  notice = roleChangeNotice({
    oldPermissions: supervisor,
    newPermissions: supervisor.filter((name) => name !== "call:coach"),
    activeCount: 0,
    onCallCount: 0,
    usingListen: true,
    usingCoach: false,
  });
  assert.equal(notice.changeLine, "");
  assert.equal(notice.warnings.length, 0);

  // 1 person wording.
  notice = roleChangeNotice({
    oldPermissions: agent,
    newPermissions: agent.filter((name) => name !== "call:own"),
    activeCount: 1,
    onCallCount: 1,
  });
  assert.equal(notice.changeLine, "This changes what 1 person can do, starting with their next action.");
  assert.match(notice.warnings[0], /^Someone with this role is on a call now/);
});

test("role use summary reads active people, calls and supervision", () => {
  const people = [
    { id: "p1", role: "role_billing", active: true, work: { on_call: "inbound" }, supervising: ["listen"] },
    { id: "p2", role: "role_billing", active: true, work: { on_call: null }, supervising: ["coach"] },
    { id: "p3", role: "role_billing", active: true, work: {}, supervising: ["join"] },
    { id: "p4", role: "role_billing", active: true, work: { wrap_up: true }, supervising: [] },
    { id: "p5", role: "role_billing", active: false, work: { on_call: "inbound" }, supervising: ["listen"] },
    { id: "p6", role: "agent", active: true, work: { on_call: "inbound" }, supervising: [] },
  ];
  assert.deepEqual(roleUseSummary("role_billing", people), {
    activeCount: 4,
    onCallCount: 1,
    usingListen: true,
    usingCoach: true,
    usingJoin: true,
  });
});
