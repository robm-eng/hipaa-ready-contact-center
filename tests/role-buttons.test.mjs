import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  BUTTON_PERMISSIONS,
  PERMISSIONS,
  canUseButton,
  canSeeView,
  roleLabel,
  signedInIdentity,
  STARTING_ROLES,
} from "../lib/access.mjs";

const VIEW_KEYS = ["work", "operations", "history", "reports", "setup", "privacy"];
const perms = (role) => STARTING_ROLES.find((item) => item.id === role)?.permissions;

test("every button in the one role list points at a real permission name", () => {
  const buttons = Object.entries(BUTTON_PERMISSIONS);
  assert.ok(buttons.length >= 20);
  for (const [button, action] of buttons) {
    assert.match(action, /^[a-z]+:[a-z_]+$/, button);
    assert.equal(Object.hasOwn(PERMISSIONS, action), true, `${button} -> ${action}`);
  }
  assert.equal(canUseButton(perms("agent"), "no_such_button"), false);
  assert.equal(canUseButton(perms("owner"), "callTake"), false);
  assert.equal(canUseButton(undefined, "callTake"), false);
  assert.equal(canUseButton(perms("admin"), "toString"), false);
  assert.equal(canUseButton("admin", "callTake"), false, "role name strings are not permission lists");
});

test("buttons and pages follow each role", () => {
  assert.deepEqual(
    VIEW_KEYS.filter((key) => canSeeView(perms("agent"), key)),
    ["work", "history", "privacy"],
  );
  assert.deepEqual(
    VIEW_KEYS.filter((key) => canSeeView(perms("supervisor"), key)),
    ["work", "operations", "history", "reports", "setup", "privacy"],
  );
  assert.equal(canSeeView(perms("supervisor"), "setup"), true);
  assert.equal(canUseButton(perms("supervisor"), "setupSave"), false);
  assert.equal(canUseButton(perms("supervisor"), "linesManage"), true);
  assert.deepEqual(
    VIEW_KEYS.filter((key) => canSeeView(perms("admin"), key)),
    VIEW_KEYS,
  );

  for (const allowed of ["callTake", "callDial", "callControl", "callbacksWork", "wrapOutcome"]) {
    assert.equal(canUseButton(perms("agent"), allowed), true, allowed);
  }
  assert.equal(canUseButton(perms("agent"), "demoCaller"), false);
  assert.equal(canUseButton(perms("supervisor"), "demoCaller"), true);
  assert.equal(canUseButton(perms("admin"), "demoCaller"), true);
  for (const blocked of [
    "peopleManage",
    "setupSave",
    "supervisorListen",
    "supervisorCoach",
    "supervisorJoin",
    "recordingManage",
    "reportsView",
    "auditRead",
    "linesManage",
  ]) {
    assert.equal(canUseButton(perms("agent"), blocked), false, blocked);
  }

  for (const allowed of [
    "supervisorListen",
    "supervisorCoach",
    "supervisorJoin",
    "reportsView",
    "reportsExport",
    "linesManage",
  ]) {
    assert.equal(canUseButton(perms("supervisor"), allowed), true, allowed);
  }
  for (const blocked of [
    "peopleManage",
    "setupSave",
    "recordingManage",
    "auditRead",
  ]) {
    assert.equal(canUseButton(perms("supervisor"), blocked), false, blocked);
  }

  for (const button of Object.keys(BUTTON_PERMISSIONS)) {
    assert.equal(canUseButton(perms("admin"), button), true, button);
  }
});

test("signed-in identity shows the person's own name and role label", () => {
  assert.equal(roleLabel("agent"), "Agent");
  assert.equal(roleLabel("supervisor"), "Supervisor");
  assert.equal(roleLabel("admin"), "Admin");
  assert.equal(roleLabel("toString"), "");
  assert.equal(roleLabel(undefined), "");
  assert.deepEqual(
    signedInIdentity({ display_name: "Avery Admin", username: "avery.admin", role: "admin" }),
    { name: "Avery Admin", role: "Admin" },
  );
  assert.deepEqual(
    signedInIdentity({ username: "maya.chen", role: "agent" }),
    { name: "maya.chen", role: "Agent" },
  );
  assert.equal(signedInIdentity(null), null);
});

test("Workspace, Settings, Work and Interaction draw buttons from that list", () => {
  const workspace = readFileSync("components/workspace/Workspace.jsx", "utf8");
  assert.match(workspace, /canUseButton/);
  assert.match(workspace, /canSeeView/);
  assert.match(workspace, /visibleViews/);
  assert.match(workspace, /signedInIdentity\(access\?\.person\)/);
  assert.match(workspace, /className="me-name"/);
  assert.match(workspace, /className="me-role"/);
  assert.match(workspace, /!\(access && live\)[\s\S]*?aria-label="Agent"/);

  const settings = readFileSync("components/workspace/Settings.jsx", "utf8");
  assert.match(settings, /canUseButton/);
  for (const button of ["peopleManage", "setupSave"]) {
    assert.match(settings, new RegExp(button), button);
  }
  assert.doesNotMatch(settings, /setupRecheck|setupTestRun/);

  const work = readFileSync("components/workspace/Work.jsx", "utf8");
  assert.match(work, /allowed\?\.\("callTake"\)/);
  assert.match(work, /allowed\?\.\("callbacksWork"\)/);
  assert.match(work, /allowed\?\.\("navOperations"\) !== false/);
  assert.doesNotMatch(work, /navSetup|#setup/);
  assert.match(work, /allowed\?\.\("demoCaller"\) !== false/);

  const interaction = readFileSync("components/workspace/Interaction.jsx", "utf8");
  assert.match(interaction, /allowed\?\.\("callDial"\)/);
  assert.match(interaction, /allowed\?\.\("wrapOutcome"\)/);
});
