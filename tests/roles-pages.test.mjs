import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { pagePermissions, firstPage } from "../lib/roles.mjs";
import { pagePermissions as pagePermissionsFromAccess } from "../lib/access.mjs";
import { STARTING_ROLES, canUseButton, canSeeView, canOpenSetup } from "../lib/roles.mjs";

const permsOf = (id) => STARTING_ROLES.find((role) => role.id === id).permissions;
const reportsViewer = ["state:full", "reports:view"];

test("pagePermissions adds only call:own and outcome:own while finishing", () => {
  assert.equal(pagePermissionsFromAccess, pagePermissions);
  const plain = pagePermissions(reportsViewer, { finishing: false });
  assert.deepEqual([...plain].sort(), [...reportsViewer].sort());
  assert.equal(canUseButton(plain, "callControl"), false);
  assert.equal(canUseButton(plain, "wrapOutcome"), false);

  const finishing = pagePermissions(reportsViewer, { finishing: true });
  assert.deepEqual(
    [...finishing].sort(),
    [...new Set([...reportsViewer, "call:own", "outcome:own"])].sort(),
  );
  for (const added of ["call:own", "outcome:own"]) {
    assert.equal(finishing.includes(added), true, added);
  }
  for (const notAdded of [
    "agent:own",
    "callbacks:work",
    "call:transfer",
    "call:transfer_outside",
    "call:bring_in",
    "call:listen",
    "call:coach",
    "call:join",
    "recording:control",
    "settings:write",
    "roles:manage",
  ]) {
    assert.equal(finishing.includes(notAdded), false, notAdded);
  }
  assert.equal(canUseButton(finishing, "callControl"), true);
  assert.equal(canUseButton(finishing, "wrapOutcome"), true);
  assert.equal(canUseButton(finishing, "callTake"), true);
  assert.equal(canUseButton(finishing, "callbacksWork"), false);
  assert.equal(canUseButton(finishing, "callTransfer"), false);
  assert.equal(canSeeView(finishing, "work"), true);
  assert.equal(canSeeView(finishing, "operations"), true);

  assert.deepEqual([...pagePermissions(undefined, { finishing: true })].sort(), [
    "call:own",
    "outcome:own",
  ]);
  assert.deepEqual(pagePermissions([], { finishing: false }), []);
  // The starting agent list is unchanged when not finishing.
  assert.deepEqual(pagePermissions(permsOf("agent"), { finishing: false }), permsOf("agent"));
});

test("Workspace uses pagePermissions in allowed, visibleViews and allowedKey; finishing is call or wrap", async () => {
  const source = await readFile("components/workspace/Workspace.jsx", "utf8");
  assert.match(source, /pagePermissions\(/);
  assert.match(source, /const\s+finishing\s*=\s*Boolean\(\s*(?:base|d)\.call\s*\|\|\s*(?:base|d)\.wrap\s*\)/);
  assert.match(source, /canUseButton\(pagePerms,\s*button\)/);
  assert.match(source, /canSeeView\(pagePerms,\s*key\)/);
  assert.match(source, /import\s*\{[^}]*pagePermissions[^}]*\}\s*from\s*"\.\.\/\.\.\/lib\/access\.mjs"/s);

  const gate = await readFile("components/access/AccessGate.jsx", "utf8");
  assert.match(gate, /<Workspace access=\{access\} \/>/);
  assert.doesNotMatch(gate, /<Workspace[^>]*key=/);
});

test("privacy needs no permission; everyone signed in can see it", () => {
  assert.equal(canUseButton([], "navPrivacy"), true);
  assert.equal(canUseButton(undefined, "navPrivacy"), true);
  assert.equal(canSeeView([], "privacy"), true);
  assert.equal(canSeeView(["state:full"], "privacy"), true);
  assert.equal(canSeeView(["call:own"], "privacy"), true);
  // Other pages still need their permissions.
  assert.equal(canSeeView([], "work"), false);
  assert.equal(canSeeView([], "operations"), false);
  assert.equal(canSeeView([], "history"), false);
  assert.equal(canSeeView([], "setup"), false);
});

test("firstPage keeps an allowed asked page, otherwise the first visible page in menu order", () => {
  // A viewer who sees everyone's calls but cannot take calls opens Supervisor.
  assert.equal(firstPage("work", ["state:full"]), "operations");
  assert.equal(firstPage("operations", ["state:full"]), "operations");
  assert.equal(firstPage("setup", ["state:full"]), "operations");
  assert.equal(firstPage("operations", ["state:full", "reports:view"]), "operations");
  assert.equal(firstPage("privacy", ["state:full"]), "privacy");
  // Without call:own, state:full or setup, Privacy is still there.
  assert.equal(firstPage("work", ["reports:view"]), "privacy");
  assert.equal(firstPage("", ["reports:view"]), "privacy");
  assert.equal(firstPage("work", []), "privacy");
  // Switching from a page to another allowed page keeps the asked page.
  assert.equal(firstPage("history", ["state:full"]), "history");
  assert.equal(firstPage("setup", STARTING_ROLES.find((r) => r.id === "admin").permissions), "setup");
  // Agents have work/history/privacy.
  const agent = STARTING_ROLES.find((r) => r.id === "agent").permissions;
  assert.equal(firstPage("work", agent), "work");
  assert.equal(firstPage("operations", agent), "work");
  assert.equal(firstPage("setup", agent), "work");
  assert.equal(firstPage("history", agent), "history");
  // A supervisor who loses call:own but keeps state:full lands on Supervisor.
  assert.equal(firstPage("work", ["state:full", "call:listen"]), "operations");
  // Only a string asked page is used; any other shape falls back to menu order.
  assert.equal(
    firstPage(["privacy", "history", "setup"], ["call:own"]),
    "work",
  );
  assert.equal(
    firstPage(["privacy", "history", "setup"], ["state:full"]),
    "operations",
  );
  assert.equal(
    firstPage({ asked: "history" }, ["call:own"]),
    "work",
  );
  assert.equal(
    firstPage(["privacy", "history", "setup"], ["state:full", "call:own"]),
    "work",
  );
});

test("Setup opens with any one setup permission; one rule decides menu and page", () => {
  const setupPermissions = [
    "settings:write",
    "lines:manage",
    "users:manage",
    "roles:manage",
    "audit:read",
  ];
  for (const permission of setupPermissions) {
    assert.equal(canOpenSetup([permission]), true, permission);
    assert.equal(canSeeView([permission], "setup"), true, permission);
    assert.equal(canUseButton([permission], "navSetup"), true, permission);
  }
  for (const permission of [
    "call:own",
    "state:full",
    "call:listen",
    "callbacks:work",
    "reports:view",
    "texting:send",
  ]) {
    assert.equal(canOpenSetup([permission]), false, permission);
    assert.equal(canSeeView([permission], "setup"), false, permission);
    assert.equal(canUseButton([permission], "navSetup"), false, permission);
  }
  assert.equal(canOpenSetup([]), false);
  assert.equal(canOpenSetup(undefined), false);
  assert.equal(canOpenSetup("settings:write"), false);
  assert.equal(canOpenSetup(["state:full", "call:listen"]), false);
  assert.deepEqual(
    ["work", "operations", "history", "setup", "privacy"].filter((key) =>
      canSeeView(["lines:manage"], key),
    ),
    ["setup", "privacy"],
  );
});

test("Workspace route and page-loss handling use firstPage", async () => {
  const source = await readFile("components/workspace/Workspace.jsx", "utf8");
  assert.match(source, /import\s*\{[^}]*firstPage[^}]*\}\s*from\s*"\.\.\/\.\.\/lib\/access\.mjs"/s);
  assert.match(source, /firstPage\(key,\s*pagePerms\)/);
  assert.match(source, /setPage\(firstPage\(/);
});
