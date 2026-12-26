import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { existsSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { permissionsForRole } from "../lib/access.mjs";

const require = createRequire(import.meta.url);
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const swc = require("next/dist/build/swc");
const React = require("react");
const { renderToStaticMarkup } = require("react-dom/server");
const jsxRuntime = require("react/jsx-runtime");

function compile(file) {
  const source = readFileSync(file, "utf8");
  return swc.transformSync(source, {
    filename: file,
    jsc: {
      parser: { syntax: "ecmascript", jsx: true },
      target: "es2022",
      transform: { react: { runtime: "automatic" } },
    },
    module: { type: "commonjs" },
  }).code;
}

const moduleCache = new Map();
function loadFile(file) {
  if (moduleCache.has(file)) return moduleCache.get(file).exports;
  if (file.endsWith(".mjs")) return require(file);
  if (file.endsWith(".css")) return {};
  if (file.endsWith("components/workspace/useDesk.js")) {
    return { request: () => Promise.resolve({}) };
  }
  const module = { exports: {} };
  moduleCache.set(file, module);
  const code = compile(file);
  const localRequire = (id) => {
    if (id === "react") return React;
    if (id === "react/jsx-runtime") return jsxRuntime;
    if (id.startsWith(".")) {
      const base = path.resolve(path.dirname(file), id);
      for (const candidate of [
        base,
        base + ".jsx",
        base + ".mjs",
        base + ".js",
        base + ".css",
      ]) {
        if (existsSync(candidate) && statSync(candidate).isFile()) {
          return loadFile(candidate);
        }
      }
    }
    return require(id);
  };
  new Function("require", "module", "exports", code)(
    localRequire,
    module,
    module.exports,
  );
  return module.exports;
}

const Settings = loadFile(path.join(root, "components/workspace/Settings.jsx")).default;

function desk() {
  return {
    s: {
      queues: [],
      signatureEnforced: true,
      settings: { connectionId: "", fromNumber: "" },
      testRun: null,
    },
    state: { signatureEnforced: true, testRun: null },
    agent: { id: "agt_maya", endpoint_value: "" },
    staff: [],
    post: () => {},
    live: false,
    disabled: false,
    call: null,
    wrap: null,
    softphoneOn: false,
  };
}

function renderSettings(props = {}) {
  return renderToStaticMarkup(
    React.createElement(Settings, {
      d: desk(),
      privacy: false,
      dirtyRef: { current: false },
      ...props,
    }),
  );
}

test("People appears in Setup only for an admin signed in through the gate", () => {
  const admin = renderSettings({
    access: {
      person: { id: "person_1", role: "admin", display_name: "Avery Admin" },
      permissions: permissionsForRole([], "admin"),
      role_name: "Admin",
    },
    section: "people",
  });
  assert.match(admin, /<h2>People<\/h2>/);
  assert.match(admin, /Add person/);
  assert.match(admin, /Loading people/);

  const supervisor = renderSettings({
    access: {
      person: { id: "person_2", role: "supervisor", display_name: "Luis Ortega" },
      permissions: permissionsForRole([], "supervisor"),
      role_name: "Supervisor",
    },
  });
  assert.equal(supervisor.includes("access-people"), false);
  assert.equal(supervisor.includes("Add person"), false);

  const agent = renderSettings({
    access: {
      person: { id: "person_3", role: "agent", display_name: "Maya Chen" },
      permissions: permissionsForRole([], "agent"),
      role_name: "Agent",
    },
  });
  assert.equal(agent.includes("access-people"), false);
  assert.equal(agent.includes("Add person"), false);

  // The button follows the permission list, not the stored role name.
  const namedAdminWithoutPermission = renderSettings({
    access: {
      person: { id: "person_4", role: "admin", display_name: "Not Allowed" },
      permissions: permissionsForRole([], "agent"),
      role_name: "Admin",
    },
  });
  assert.equal(namedAdminWithoutPermission.includes("access-people"), false);
  const customWithPermission = renderSettings({
    access: {
      person: { id: "person_5", role: "role_people_lead", display_name: "Custom Lead" },
      permissions: permissionsForRole([], "admin"),
      role_name: "People Lead",
    },
    section: "people",
  });
  assert.match(customWithPermission, /<h2>People<\/h2>/);

  // Switch off: Workspace passes no access block, so Setup is unchanged.
  const legacy = renderSettings();
  assert.equal(legacy.includes("access-people"), false);
  assert.equal(legacy.includes("Add person"), false);

  // Privacy is a separate page and never shows the People list.
  const privacy = renderSettings({
    privacy: true,
    access: {
      person: { id: "person_1", role: "admin", display_name: "Avery Admin" },
      permissions: permissionsForRole([], "admin"),
      role_name: "Admin",
    },
  });
  assert.equal(privacy.includes("access-people"), false);
  assert.equal(privacy.includes("Add person"), false);
});

test("Workspace passes the signed-in access block into the Setup screen", () => {
  const workspace = readFileSync("components/workspace/Workspace.jsx", "utf8");
  assert.match(workspace, /<Settings[\s\S]*?access=\{access\}/);
  const gate = readFileSync("components/access/AccessGate.jsx", "utf8");
  assert.match(gate, /onSignedOut/);
});


test("Supervisor Setup shows line limits and who answers which line, never admin setup or people", () => {
  const lines = [
    {
      id: "q_intake",
      name: "General Support",
      skill: "intake",
      business_hours: null,
      max_wait_seconds: 180,
      max_waiting: null,
      overflow_queue_id: null,
    },
    {
      id: "q_referral",
      name: "Billing",
      skill: "referral",
      business_hours: null,
      max_wait_seconds: 180,
      max_waiting: 4,
      overflow_queue_id: "q_intake",
    },
  ];
  const d = {
    ...desk(),
    s: { ...desk().s, queues: lines },
    state: { ...desk().state, busyLinesEnabled: true, lines },
  };
  const supervisor = renderSettings({
    d,
    access: {
      person: { id: "person_2", role: "supervisor", display_name: "Luis Ortega" },
      permissions: permissionsForRole([], "supervisor"),
    },
  });
  assert.match(supervisor, /<table class="lines-table">/);
  for (const column of ["Line", "Staff", "Open hours", "Longest wait", "Most waiting"]) {
    assert.ok(supervisor.includes(">" + column + "</th>"), column);
  }
  assert.match(supervisor, /General Support/);
  assert.match(supervisor, /Billing/);
  assert.match(supervisor, /aria-controls="line-form-q_intake"/);
  assert.match(supervisor, /aria-controls="line-form-q_referral"/);
  assert.match(supervisor, />3 min</);
  assert.match(supervisor, />No limit</);
  assert.match(supervisor, /line-staff/);
  assert.match(supervisor, /Who answers which line/);
  assert.equal(supervisor.includes("Readiness"), false);
  assert.equal(supervisor.includes("Phone and routing"), false);
  assert.equal(supervisor.includes("access-people"), false);

  // A line's form opens below its row, one at a time.
  const settings = readFileSync("components/workspace/Settings.jsx", "utf8");
  assert.match(settings, /const \[openLineId, setOpenLineId\] = useState\(""\)/);
  assert.match(settings, /setOpenLineId\(isOpen \? "" : q\.id\)/);
  assert.match(settings, /isOpen \? \([\s\S]*?<LineLimitsForm/);

  const agent = renderSettings({
    d,
    access: {
      person: { id: "person_3", role: "agent", display_name: "Maya Chen" },
      permissions: permissionsForRole([], "agent"),
    },
  });
  assert.equal(agent.includes("lines-table"), false);
  assert.equal(agent.includes("line-staff"), false);
  assert.equal(agent.includes("Readiness"), false);
});

test("People form shows names, roles, lines and profile choices without staff codes", () => {
  const panel = readFileSync("components/access/PeoplePanel.jsx", "utf8");
  assert.match(panel, /name="display_name"/);
  assert.match(panel, /name="username"/);
  assert.match(panel, /name="role"/);
  assert.match(panel, /Also takes calls/);
  assert.match(panel, /Staff profile/);
  assert.match(panel, /Create a new staff profile/);
  assert.match(panel, /profile\.display_name/);
  assert.match(panel, /line\.name/);
  assert.match(panel, /Edit lines/);
  assert.match(panel, /kind: "lines"/);
  assert.match(panel, /line_ids/);
  assert.equal(panel.includes("agt_"), false);
  assert.equal(panel.includes("Staff link"), false);
  assert.equal(panel.includes('name="staff_id"'), false);
});

test("First admin can also take calls and lands on Setup", () => {
  const screen = readFileSync("components/access/FirstAdminScreen.jsx", "utf8");
  assert.match(screen, /Also takes calls/);
  assert.match(screen, /takes_calls: takesCalls/);
  assert.match(screen, /line_ids: lineIds/);
  assert.match(screen, /data\.lines/);
  assert.match(screen, /window\.location\.hash = "setup"/);
});
