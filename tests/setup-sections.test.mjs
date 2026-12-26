import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { permissionsForRole } from "../lib/access.mjs";
import { SETUP_SECTIONS, setupSectionsFor } from "../components/workspace/setup-sections.mjs";

const withRole = (role) => ({
  person: { id: "person_" + role, role, display_name: role },
  permissions: permissionsForRole([], role),
});

test("Setup section list has the owner's order and labels", () => {
  assert.deepEqual(
    SETUP_SECTIONS.map((item) => [item.id, item.label]),
    [
      ["general", "General"],
      ["people", "People"],
      ["roles", "Roles"],
      ["lines", "Lines"],
      ["phone-menu", "Phone menu"],
      ["call-recording", "Call recording"],
      ["activity", "Activity log"],
    ],
  );
});

test("Setup sections follow permissions, never role names", () => {
  assert.deepEqual(setupSectionsFor(withRole("admin")), [
    "general",
    "people",
    "roles",
    "lines",
    "phone-menu",
    "call-recording",
    "activity",
  ]);
  assert.deepEqual(setupSectionsFor(withRole("supervisor")), ["lines", "phone-menu"]);
  assert.deepEqual(setupSectionsFor(withRole("agent")), []);
  assert.deepEqual(
    setupSectionsFor({
      person: { id: "person_auditor", role: "role_auditor" },
      permissions: ["audit:read"],
    }),
    ["activity"],
  );
  assert.deepEqual(
    setupSectionsFor({
      person: { id: "person_lead", role: "role_lead" },
      permissions: ["users:manage", "lines:manage"],
    }),
    ["people", "lines"],
  );
  // A supervisor-style lead who may manage lines but not people sees Lines
  // alone, with the line-staff table below it.
  assert.deepEqual(
    setupSectionsFor({
      person: { id: "person_lines", role: "role_lines" },
      permissions: ["lines:manage"],
    }),
    ["lines"],
  );
  // Legacy mode without an access block keeps the original manager sections.
  assert.deepEqual(setupSectionsFor(null), ["general", "lines", "call-recording"]);
  // Privacy is a separate page with no Setup sections.
  assert.deepEqual(setupSectionsFor(withRole("admin"), { privacy: true }), []);
});

test("Workspace maps each Setup section to its own address and only allowed ones", () => {
  const workspace = readFileSync("components/workspace/Workspace.jsx", "utf8");
  assert.match(workspace, /key\.startsWith\("setup\/"\)/);
  assert.match(workspace, /askedSection = key\.slice\("setup\/"\.length\)/);
  assert.match(workspace, /setupSectionsFor\(access, \{ busyLines \}\)/);
  assert.match(workspace, /sections\.includes\(askedSection\)\s*\?\s*askedSection\s*:\s*sections\[0\] \|\| ""/);
  assert.match(workspace, /"setup\/" \+ section/);
  assert.match(workspace, /history\.replaceState\(null, "", "#" \+ hash\)/);
  assert.match(workspace, /confirm\("Discard unsaved setup changes\?"\)/);
  assert.match(workspace, /history\.replaceState\(null, "", "#" \+ \(here\.hash \|\| "setup"\)\)/);
  const settings = readFileSync("components/workspace/Settings.jsx", "utf8");
  assert.match(settings, /href=\{"#setup\/" \+ item\.id\}/);
  assert.match(settings, /aria-current=\{item\.id === active \? "page" : undefined\}/);
});
