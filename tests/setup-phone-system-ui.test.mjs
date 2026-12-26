import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { existsSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { permissionsForRole } from "../lib/access.mjs";

const { SETUP_SECTIONS } = await import("../components/workspace/setup-sections.mjs");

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

const settingsModule = loadFile(path.join(root, "components/workspace/Settings.jsx"));
const Settings = settingsModule.default;
const { PhoneSystemStatus } = settingsModule;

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

const access = (role) => ({
  person: { id: `person_${role}`, role, display_name: role },
  permissions: permissionsForRole([], role),
  role_name: role,
});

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

const decode = (text) =>
  text
    .replace(/&#x27;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">");
const visible = (markup) => decode(markup.replace(/<[^>]+>/g, " ")).replace(/\s+/g, " ");

test("Setup starts with Phone system and drops the old server details", () => {
  const source = readFileSync("components/workspace/Settings.jsx", "utf8");
  const admin = source.slice(source.indexOf("const value = {"));
  for (const removed of [
    "Voice API credentials",
    "Number mapping",
    "Voice webhook",
    "Webhook URL",
    "Signature verification",
    "Staff phone",
    "phone or SIP address",
    "Call Control application",
    "AI test run",
    "Recheck",
    "Outbound number",
    "Automatically ring available staff",
    "Queue membership",
  ]) {
    assert.equal(admin.includes(removed), false, removed);
  }
  assert.match(admin, /<Box title="Phone system"/);
  assert.match(admin, /<PhoneSystemStatus/);
  assert.match(admin, /Ring free staff automatically/);
  assert.match(admin, /<Box title="Number customers see">/);
  assert.match(admin, /Number customers see/);
  assert.match(admin, /This number can't work\. It isn't connected to the phone system yet\./);
});

test("Setup sections keep the manager order: General, People, Roles, Lines, Phone menu, Call recording, Activity log", () => {
  const labels = SETUP_SECTIONS.map((item) => item.label);
  assert.deepEqual(labels, [
    "General",
    "People",
    "Roles",
    "Lines",
    "Phone menu",
    "Call recording",
    "Activity log",
  ]);
  const markup = renderSettings({ access: access("admin") });
  const links = [...markup.matchAll(/href="#setup\/([^"]+)"[^>]*>([^<]+)<\/a>/g)].map(
    (match) => [match[1], match[2]],
  );
  assert.deepEqual(links, [
    ["general", "General"],
    ["people", "People"],
    ["roles", "Roles"],
    ["lines", "Lines"],
    ["phone-menu", "Phone menu"],
    ["call-recording", "Call recording"],
    ["activity", "Activity log"],
  ]);
  const source = readFileSync("components/workspace/Settings.jsx", "utf8");
  const general = source.slice(source.indexOf("const generalPanel ="), source.indexOf("const panels ="));
  const phoneAt = general.indexOf('<Box title="Phone system"');
  const numberAt = general.indexOf('<Box title="Number customers see"');
  const ringAt = general.indexOf("setup-auto-ring");
  assert.ok(phoneAt >= 0, "Phone system in General");
  assert.ok(phoneAt < numberAt && numberAt < ringAt, "General order");
  assert.match(general, /Ring free staff automatically/);
  assert.match(source, /<LineLimitsForm[\s\S]*?onEvent=\{onEvent\}[\s\S]*?\/>/);
  assert.equal(source.includes("membership="), false);
});

test("Lines shows a staff count with one line of names, short hours and no repeated staff in the form", () => {
  const form = readFileSync("components/lines/LineLimitsForm.jsx", "utf8");
  assert.equal(form.includes("membership"), false);
  assert.equal(form.includes("Staff on this line"), false);
  const settings = readFileSync("components/workspace/Settings.jsx", "utf8");
  assert.match(settings, /membersFor\(q\)/);
  assert.equal(settings.includes("Staff on this line"), false);

  const lines = [
    {
      id: "q_intake",
      name: "General Support",
      skill: "intake",
      business_hours: { days: [1, 2, 3, 4, 5], open: "08:00", close: "18:00" },
      max_wait_seconds: 180,
      max_waiting: null,
    },
    {
      id: "q_weekend",
      name: "Weekend Line",
      skill: "weekend",
      business_hours: { days: [0, 1, 2, 3, 4, 5, 6], open: "09:30", close: "17:00" },
      max_wait_seconds: 180,
      max_waiting: 4,
    },
    {
      id: "q_empty",
      name: "Billing",
      skill: "billing",
      business_hours: null,
      max_wait_seconds: 180,
      max_waiting: 2,
    },
  ];
  const staff = [
    ...Array.from({ length: 7 }, (_, index) => ({
      display_name: `Person ${index + 1}`,
      skills: [{ skill: "intake" }],
    })),
    { display_name: "Solo Person", skills: [{ skill: "weekend" }] },
  ];
  const markup = renderSettings({
    d: {
      ...desk(),
      s: { ...desk().s, queues: lines },
      state: { ...desk().state, busyLinesEnabled: true, lines },
      staff,
    },
    access: access("admin"),
    section: "lines",
  });
  const text = visible(markup);
  assert.match(
    text,
    /7 people Person 1, Person 2, Person 3, Person 4, Person 5, Person 6, Person 7/,
  );
  assert.match(text, /1 person Solo Person/);
  assert.match(text, /Every day 9:30 AM–5 PM/);
  assert.match(text, /Mon-Fri 8 AM–6 PM/);
  assert.match(text, /No assigned staff/);

  const workspaceCss = readFileSync("components/workspace/workspace.css", "utf8");
  assert.equal(workspaceCss.includes(".line-membership"), false);
  const namesRule =
    workspaceCss.match(/\.cc \.lines-setup \.lines-table \.line-staff-names \{[^}]*\}/)?.[0] ?? "";
  assert.match(namesRule, /text-overflow: ellipsis;/);
  assert.match(namesRule, /white-space: nowrap;/);
});

test("Phone system line: working and practice have no contact; not working names one; unknown is quiet with Check again and no contact", () => {
  const render = (phoneSystem) =>
    renderToStaticMarkup(
      React.createElement(PhoneSystemStatus, {
        phoneSystem,
        onCheckAgain() {},
      }),
    );
  const working = render({ status: "working", message: "Working", contact: null });
  assert.equal(visible(working).trim(), "Working");
  assert.equal(working.includes("Check again"), false);
  assert.equal(working.includes("quiet"), false);

  const practice = render({
    status: "practice",
    message: "Practice mode: no real calls",
    contact: null,
  });
  assert.equal(visible(practice).trim(), "Practice mode: no real calls");

  const broken = render({
    status: "not_working",
    message: "Not working: calls can't come in or go out",
    contact: "Dana",
  });
  assert.equal(
    visible(broken).trim(),
    "Not working: calls can't come in or go out. Tell Dana.",
  );
  assert.equal(broken.includes("Check again"), false);

  let checked = 0;
  const unknownMarkup = renderToStaticMarkup(
    React.createElement(PhoneSystemStatus, {
      phoneSystem: {
        status: "unknown",
        message: "Can't check the phone system right now. Calls may still work.",
        contact: null,
      },
      onCheckAgain() {
        checked += 1;
      },
    }),
  );
  const unknownText = visible(unknownMarkup).trim();
  assert.equal(
    unknownText,
    "Can't check the phone system right now. Calls may still work. Check again",
  );
  assert.equal(unknownText.includes("Tell"), false);
  assert.match(unknownMarkup, /class="phone-system-line unknown quiet"/);
  assert.match(unknownMarkup, /<button type="button">Check again<\/button>/);
});

test("loading Setup starts with Phone system for managers and explains the wait", () => {
  const markup = renderSettings({ access: access("admin") });
  const text = visible(markup);
  assert.match(text, /Phone system/);
  assert.match(text, /Loading configuration/);
  assert.match(markup, /href="#setup\/general" aria-current="page">General</);
  assert.equal(markup.includes("access-people"), false);
});

test("a supervisor without settings:write sees no Phone system status or number form", () => {
  const markup = renderSettings({ access: access("supervisor") });
  const text = visible(markup);
  assert.equal(text.includes("Phone system"), false);
  assert.equal(text.includes("Number customers see"), false);
  assert.equal(text.includes("Loading configuration"), false);
  assert.match(text, /Lines/);
});

test("a person with no setup permissions gets none of the manager sections", () => {
  const markup = renderSettings({ access: access("agent") });
  const text = visible(markup);
  assert.equal(text.includes("Phone system"), false);
  assert.equal(text.includes("Number customers see"), false);
  assert.equal(text.includes("Lines"), false);
  assert.equal(markup.includes("access-people"), false);
});
