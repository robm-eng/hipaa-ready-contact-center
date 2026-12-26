// Staff screens speak plain words. This test renders each staff screen with
// made-up data and fails when a technical word reaches the visible text or an
// accessible label (aria-label, title, placeholder, alt).
import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { canUseButton, permissionsForRole } from "../lib/access.mjs";

process.env.CC_LOCAL_DB_PATH = ":memory:";
delete process.env.CC_OPERATOR_PASSWORD;
for (const key of [
  "TELNYX_API_KEY",
  "TELNYX_PUBLIC_KEY",
  "CC_SUPPORT_CONTACT",
  "CC_RECORDING_BUCKET",
  "CC_RECORDING_REGION",
  "CC_RECORDING_ENDPOINT",
]) {
  delete process.env[key];
}

const require = createRequire(import.meta.url);
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const swc = require("next/dist/build/swc");
const React = require("react");
const { renderToStaticMarkup } = require("react-dom/server");
const jsxRuntime = require("react/jsx-runtime");

// ----- the word list -----
const TECHNICAL_WORDS = [
  "\\bAPI\\b",
  "\\bwebhooks?\\b",
  "\\bURLs?\\b",
  "https?:\\/\\/",
  "\\bendpoints?\\b",
  "\\bcredentials?\\b",
  "\\btokens?\\b",
  "\\bsecrets?\\b",
  "\\bservers?\\b",
  "\\bdatabases?\\b",
  "\\bJSON\\b",
  "\\bweb\\s?sockets?\\b",
  "\\bSIP\\b",
  "\\bTeXML\\b",
  "\\bconnection\\s+IDs?\\b",
  "\\bapplication\\s+IDs?\\b",
  "\\bcall\\s+control\\b",
  "\\bcall_control\\b",
  "\\.env\\b",
  "\\benvironment\\s+variables?\\b",
  "\\bCC_",
  "\\bNEXT_PUBLIC\\b",
  "\\blocalhost\\b",
  "\\bTelnyx\\b",
  "\\bOpenCode\\b",
  "\\bDeepgram\\b",
  "\\bpayloads?\\b",
  "\\bbuckets?\\b",
  "\\bS3\\b",
  "\\bsync\\b",
  "\\bUUIDs?\\b",
  "\\bnull\\b",
  "\\bundefined\\b",
  "\\[object Object\\]",
  "\\b(?:call|agent|line)_[a-z0-9]+\\b",
];
const TECHNICAL = new RegExp("(" + TECHNICAL_WORDS.join("|") + ")", "i");

// Allowed entries carry a reason. Keep this list short.
const ALLOWED = [
  {
    hit: "call_fx_hist_01",
    reason: "Reference shown only to people with audit:read on History",
  },
];

function technicalHits(value) {
  const hits = [];
  for (const match of String(value).matchAll(new RegExp(TECHNICAL.source, "gi"))) {
    const hit = match[0];
    const allowed = ALLOWED.some(
      (entry) => entry.hit instanceof RegExp ? entry.hit.test(hit) : entry.hit === hit,
    );
    if (!allowed) hits.push(hit);
  }
  return [...new Set(hits)];
}

function assertPlain(value, where) {
  const hits = technicalHits(value);
  assert.deepEqual(
    hits,
    [],
    `${where} must not show technical words ${JSON.stringify(hits)} in: ${String(value).slice(0, 700)}`,
  );
}

// ----- render helpers (copied from tests/privacy-plain.test.mjs) -----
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

// React override lets a test feed loaded state into a panel that normally
// loads it in useEffect (which server rendering does not run).
let stateQueue = [];
const HookReact = {
  ...React,
  useState(initial) {
    if (stateQueue.length > 0) return [stateQueue.shift(), () => {}];
    return React.useState(initial);
  },
};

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
    if (id === "react") return HookReact;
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

const load = (...parts) => loadFile(path.join(root, ...parts));

function renderWithStates(Component, props, states = []) {
  stateQueue = [...states];
  try {
    return renderToStaticMarkup(React.createElement(Component, props));
  } finally {
    stateQueue = [];
  }
}

function decode(text) {
  return text
    .replace(/&#x27;|&#39;|&apos;/g, "'")
    .replace(/&quot;|&#34;/g, '"')
    .replace(/&amp;|&#38;/g, "&")
    .replace(/&lt;|&#60;/g, "<")
    .replace(/&gt;|&#62;/g, ">")
    .replace(/&nbsp;|&#160;/g, " ")
    .replace(/&#x2F;|&#47;/g, "/");
}

// Text a staff person sees or hears from a screen reader: element text plus
// labels, titles, placeholders and alt text. Tags and attributes are stripped.
function screenText(markup) {
  const labels = [];
  for (const match of markup.matchAll(/\b(aria-label|aria-description|title|placeholder|alt)="([^"]*)"/g)) {
    labels.push(decode(match[2]));
  }
  const stripped = markup
    .replace(/<script\b[\s\S]*?<\/script>/gi, " ")
    .replace(/<style\b[\s\S]*?<\/style>/gi, " ")
    .replace(/<[^>]+>/g, " ");
  return decode(stripped + " " + labels.join(" "))
    .replace(/\s+/g, " ")
    .trim();
}

// ----- shared made-up data -----
const NOW = Date.parse("2026-12-25T15:00:00.000Z");
const adminAccess = {
  person: { id: "person_admin", role: "admin", display_name: "Avery Admin", username: "avery" },
  permissions: permissionsForRole([], "admin"),
  role_name: "admin",
  onSignedOut() {},
};
const agentAccess = {
  person: { id: "person_agent", role: "agent", display_name: "Maya Agent", username: "maya" },
  permissions: permissionsForRole([], "agent"),
  role_name: "agent",
  onSignedOut() {},
};

function baseDesk(overrides = {}) {
  return {
    s: {
      settings: {},
      queues: [],
      callbacks: [],
      calls: [],
      contacts: [],
      testRun: null,
    },
    state: { signatureEnforced: true, testRun: null, lines: [] },
    agent: { id: "agent_maya", display_name: "Maya Agent", endpoint_value: "" },
    staff: [],
    post: async () => true,
    live: false,
    disabled: false,
    call: null,
    wrap: null,
    softphoneOn: false,
    now: NOW,
    ...overrides,
  };
}

// ----- Privacy -----
const Settings = load("components/workspace/Settings.jsx").default;

function privacyText(privacyInfo) {
  const markup = renderToStaticMarkup(
    React.createElement(Settings, {
      d: baseDesk(),
      privacy: true,
      privacyInfo,
    }),
  );
  return screenText(markup);
}

test("Privacy screen shows plain words in every recording state", () => {
  const states = [
    { known: true, recordCalls: true, transcriptsEnabled: true, retentionDays: 14, noticeEnabled: true, canRecord: true },
    { known: true, recordCalls: true, transcriptsEnabled: false, retentionDays: 30, noticeEnabled: false, canRecord: true },
    { known: true, recordCalls: false, transcriptsEnabled: false, retentionDays: 30, noticeEnabled: false, canRecord: true },
    { known: true, recordCalls: false, transcriptsEnabled: false, retentionDays: 30, noticeEnabled: false, canRecord: false },
    { known: false, recordCalls: false, transcriptsEnabled: false, retentionDays: 30, noticeEnabled: false, canRecord: false },
  ];
  for (const recordingSummary of states) {
    assertPlain(privacyText({ recordingSummary, supportContact: "Dana Support" }), "Privacy");
  }
  assertPlain(privacyText(undefined), "Privacy (loading)");
});

// ----- Setup General -----
const PHONE_SYSTEM_MESSAGES = {
  working: "Working",
  practice: "Practice mode: no real calls",
  not_working: "Not working: calls can't come in or go out",
  partly_working: "Partly working: the number customers see isn't connected",
  unknown: "Can't check the phone system right now. Calls may still work.",
};

function settingsConfig(status) {
  return {
    listsChecked: true,
    phoneNumbers: [
      { id: "num_1", phone_number: "+14155550100", connection_id: "app_1" },
    ],
    callControlApplications: [{ id: "app_1", name: "Front desk" }],
    phoneSystem: {
      status,
      message: PHONE_SYSTEM_MESSAGES[status],
      contact: "Dana Support",
    },
  };
}

function setupGeneralText(status) {
  const d = baseDesk({
    s: { ...baseDesk().s, settings: { fromNumber: "+14155550100", connectionId: "app_1", autoRing: true } },
    state: { ...baseDesk().state, busyLinesEnabled: true, lines: [] },
  });
  return screenText(
    renderWithStates(
      Settings,
      {
        d,
        privacy: false,
        dirtyRef: { current: false },
        access: adminAccess,
        section: "general",
      },
      [settingsConfig(status), 0, false, {}, "", null],
    ),
  );
}

test("Setup General shows plain words for every phone system status", () => {
  for (const status of Object.keys(PHONE_SYSTEM_MESSAGES)) {
    const text = setupGeneralText(status);
    assert.ok(text.length > 20, "Setup General rendered");
    assertPlain(text, `Setup General (${status})`);
  }
});

// ----- People -----
const { STARTING_ROLES } = await import("../lib/roles.mjs");
const PeoplePanel = load("components/access/PeoplePanel.jsx").default;
const peopleFixture = [
  {
    id: "person_1",
    display_name: "Maya Agent",
    username: "maya",
    role: "agent",
    staff_id: "agent_maya",
    active: true,
    work: { on_call: null, offered: false, wrap_up: false, available: true },
  },
  {
    id: "person_2",
    display_name: "Avery Admin",
    username: "avery",
    role: "admin",
    active: true,
    work: {},
  },
  {
    id: "person_3",
    display_name: "Sam Supervisor",
    username: "sam",
    role: "supervisor",
    active: false,
    work: {},
  },
];

function peopleText() {
  return screenText(
    renderWithStates(
      PeoplePanel,
      { onSignedOut() {} },
      [
        peopleFixture,
        [{ id: "line_intake", name: "General Support", skill: "intake" }],
        [{ id: "agent_maya", display_name: "Maya Agent", skills: [{ skill: "intake" }] }],
        [...STARTING_ROLES],
        false,
        "",
        "",
        "",
        "",
        false,
        { display_name: "", username: "", role: STARTING_ROLES[0].id, takesCalls: true, profile: "new", line_ids: [] },
        "",
        null,
        { id: "", message: "" },
        null,
        { id: "", message: "" },
        null,
        { id: "", message: "" },
        null,
        { id: "", message: "" },
        null,
        "",
      ],
    ),
  );
}

test("People screen shows plain words", () => {
  const text = peopleText();
  assert.match(text, /Maya Agent/);
  assertPlain(text, "People");
});

// ----- Roles -----
const { PERMISSION_CHOICES } = await import("../lib/roles.mjs");
const RolesPanel = load("components/access/RolesPanel.jsx").default;
const rolePeopleFixture = [
  { id: "person_1", display_name: "Maya Agent", role: "agent", active: true },
  { id: "person_2", display_name: "Avery Admin", role: "admin", active: true },
  { id: "person_3", display_name: "Sam Supervisor", role: "supervisor", active: true },
];

function rolesText(addOpen = false) {
  return screenText(
    renderWithStates(
      RolesPanel,
      { onSignedOut() {} },
      [
        [...STARTING_ROLES],
        PERMISSION_CHOICES,
        rolePeopleFixture,
        false,
        "",
        "",
        "",
        false,
        "",
        addOpen,
        addOpen ? "Evening desk" : "",
        "",
        [],
        "",
        "",
        null,
        0,
        null,
      ],
    ),
  );
}

test("Roles screen shows plain words", () => {
  const text = rolesText();
  assert.match(text, /Roles/);
  assertPlain(text, "Roles");
  assertPlain(rolesText(true), "Roles (add role form)");
});

// ----- Lines -----
const lineFixtures = [
  {
    id: "q_intake",
    name: "General Support",
    skill: "intake",
    business_hours: { days: [1, 2, 3, 4, 5], open: "08:00", close: "18:00", timezone: "America/New_York" },
    after_hours_message: "Our office is closed. Please call back during open hours.",
    max_wait_seconds: 180,
    max_waiting: null,
    overflow_queue_id: "",
  },
  {
    id: "q_billing",
    name: "Billing",
    skill: "billing",
    business_hours: null,
    after_hours_message: "",
    max_wait_seconds: 240,
    max_waiting: 4,
    overflow_queue_id: "q_intake",
  },
];
const lineStaffFixture = [
  { id: "agent_maya", display_name: "Maya Agent", skills: [{ skill: "intake" }] },
  { id: "agent_luis", display_name: "Luis Agent", skills: [{ skill: "intake" }, { skill: "billing" }] },
];

function linesText(openLine = "") {
  const d = baseDesk({
    s: { ...baseDesk().s, queues: lineFixtures },
    state: { ...baseDesk().state, busyLinesEnabled: true, lines: lineFixtures },
    staff: lineStaffFixture,
    onEvent: async () => ({ ok: true }),
  });
  return screenText(
    renderWithStates(
      Settings,
      {
        d,
        privacy: false,
        dirtyRef: { current: false },
        access: adminAccess,
        section: "lines",
      },
      openLine ? [null, 0, false, {}, "", null, openLine] : [],
    ),
  );
}

test("Lines screen shows plain words", () => {
  const text = linesText();
  assert.match(text, /General Support/);
  assertPlain(text, "Lines");
  const open = linesText("q_intake");
  assert.match(open, /hours and waiting/);
  assertPlain(open, "Lines (open line)");
});

// ----- Phone menu -----
const MenuPage = load("components/menu/MenuPage.jsx").default;
const menuLines = [
  { id: "q_intake", name: "General Support", hasStaff: true, afterHoursMessage: "" },
  { id: "q_referral", name: "Billing", hasStaff: true, afterHoursMessage: "" },
  { id: "q_triage", name: "Tier 2 Triage", hasStaff: false, afterHoursMessage: "" },
];
const menuContent = {
  greeting: "Thank you for calling Contact Center.",
  keys: [
    { digit: "1", words: "to speak with someone", when: "first", ending: { kind: "line", lineId: "q_intake" } },
    { digit: "2", words: "for billing", when: "later", ending: { kind: "line", lineId: "q_referral" } },
    { digit: "3", words: "for tier 2 triage", when: "later", ending: { kind: "line", lineId: "q_triage" } },
    { digit: "4", words: "to request a callback", when: "later", ending: { kind: "callback", lineId: "q_intake" } },
  ],
  silence: { lineId: "q_intake" },
};
const menuNumber = {
  number: "+14155550190",
  label: "Main line",
  rev: 4,
  live: {
    version: 2,
    content: menuContent,
    by: "Maya Chen",
    at: "2026-12-20T15:04:00.000Z",
    starting: false,
    problems: [],
    fallback: false,
  },
  draft: null,
  versions: [
    { version: 2, content: menuContent, by: "Maya Chen", at: "2026-12-20T15:04:00.000Z", from: null },
  ],
};

function phoneMenuText(overrides = {}) {
  const noop = () => {};
  return screenText(
    renderToStaticMarkup(
      React.createElement(MenuPage, {
        number: menuNumber,
        numbers: [menuNumber],
        lines: menuLines,
        canEdit: true,
        content: menuContent,
        checks: { problems: [], warnings: [] },
        dirty: false,
        busy: "",
        status: "",
        conflict: "",
        actionError: null,
        putBackStopped: null,
        selectedIndex: -1,
        onSelectNumber: noop,
        onSelectKey: noop,
        onChange: noop,
        onSaveDraft: noop,
        onDiscardDraft: noop,
        onPublish: noop,
        onReload: noop,
        onPutBack: noop,
        onView: noop,
        onCloseStopped: noop,
        ...overrides,
      }),
    ),
  );
}

test("Phone menu screen shows plain words", () => {
  const text = phoneMenuText();
  assert.match(text, /Phone menu/);
  assertPlain(text, "Phone menu");
  assertPlain(phoneMenuText({ selectedIndex: 0 }), "Phone menu (key selected)");
});

// ----- Call recording -----
const { RecordingSettings } = load("components/workspace/Recording.jsx");

function recordingText(mode) {
  const canRecord = mode !== "not_set_up";
  const settings = {
    recordCalls: mode === "on",
    noticeEnabled: mode === "on",
    noticeText: "This call may be recorded for quality and training.",
    transcriptsEnabled: mode === "on",
    transcribeEngine: "engine_a",
    transcribeEngines: [{ id: "engine_a", name: "Deepgram Nova-3 Medical" }],
    retentionDays: 30,
    canRecord,
  };
  let markup = renderWithStates(
    RecordingSettings,
    { d: baseDesk(), contact: "Dana Support" },
    [settings, settings, [], "", "", false],
  );
  return screenText(markup);
}

test("Call recording screen shows plain words whether on, off or not set up", () => {
  for (const mode of ["on", "off", "not_set_up"]) {
    const text = recordingText(mode);
    assert.match(text, /Call recording/);
    assertPlain(text, `Call recording (${mode})`);
  }
  const notSetUp = recordingText("not_set_up");
  assert.match(notSetUp, /Recording isn't set up on this system yet\. Tell Dana Support\./);
});

// ----- Activity log -----
const ActivityLog = load("components/access/ActivityLog.jsx").default;

function activityText() {
  const entries = [
    {
      id: "entry_1",
      at: "2026-12-24T14:22:00.000Z",
      personName: "Avery Admin",
      sentence: "Changed who answers the General Support line.",
      type: "Setup",
    },
    {
      id: "entry_2",
      at: "2026-12-24T15:03:00.000Z",
      personName: "Maya Agent",
      sentence: "Signed in.",
      type: "Sign in",
    },
  ];
  return screenText(
    renderWithStates(
      ActivityLog,
      { onSignedOut() {} },
      [
        { person: "", type: "", when: "any" },
        entries,
        [{ id: "person_1", name: "Avery Admin" }, { id: "person_2", name: "Maya Agent" }],
        ["Setup", "Sign in"],
        "next_1",
        false,
        false,
        "",
        "",
        0,
      ],
    ),
  );
}

test("Activity log screen shows plain words", () => {
  const text = activityText();
  assert.match(text, /Activity log/);
  assert.match(text, /Changed who answers/);
  assertPlain(text, "Activity log");
});

// ----- My work -----
const Work = load("components/workspace/Work.jsx").default;
const { Worklist } = load("components/workspace/Work.jsx");
const CallBar = load("components/workspace/CallBar.jsx").default;
const TransferScreen = load("components/transfers/TransferScreen.jsx").default;
const CallbackOfferCard = load("components/lines/CallbackOfferCard.jsx").default;
const CallbacksList = load("components/lines/CallbacksList.jsx").default;
const { buildRecord } = require(path.join(root, "components/transfers/record.mjs"));
const { buildScene, STAFF, LINES, presenceAt } = require(path.join(root, "tests/helpers/transfer-fixtures.mjs"));
const {
  PREVIEW_NOW,
  PREVIEW_AGENT_ID,
  makePreviewState,
} = await import("../components/lines/fixtures.mjs");
const { callbacksView, callbackOfferView } = await import("../components/lines/view.mjs");

function workCall(overrides = {}) {
  return {
    id: "call_fx_work",
    state: "bridged",
    direction: "inbound",
    caller_label: "Jordan Alvarez",
    caller_number: "+14155550181",
    destination_number: "+13125550100",
    queue_id: "q_intake",
    line_id: "q_intake",
    skill: "intake",
    reason: "New home-health intake after hospital discharge",
    notes: "",
    created_at: "2026-12-24T15:00:00.000Z",
    queue_entered_at: "2026-12-24T15:00:00.000Z",
    connected_at: "2026-12-24T15:00:10.000Z",
    agent_id: "agt_maya",
    disposition: null,
    ...overrides,
  };
}

function workDesk(role) {
  const access = role === "admin" ? adminAccess : agentAccess;
  const preview = makePreviewState({ now: PREVIEW_NOW });
  const lines = preview.lines.map((line) => ({
    ...line,
    hasStaff: true,
    afterHoursMessage: line.after_hours_message,
  }));
  const state = {
    ...preview,
    mode: "demo",
    viewer: { id: access.person.id, name: access.person.display_name, role, agentId: PREVIEW_AGENT_ID },
    testRun: null,
    transfersEnabled: true,
    busyLinesEnabled: true,
  };
  const contacts = [
    {
      id: "con_jordan",
      label: "Jordan Alvarez",
      number: "+14155550181",
      queue_id: "q_intake",
      reason: "New home-health intake after hospital discharge",
    },
  ];
  const s = {
    contacts,
    queues: lines,
    lines,
    calls: [],
    callbacks: preview.callbacks,
    agents: preview.agents,
    legs: [],
    settings: {},
    queuesView: lines.map((line) => ({
      id: line.id,
      name: line.name,
      waiting: 1,
      available_agents: 2,
    })),
  };
  const agent = { ...preview.agents[0], endpoint_value: "+14155550181" };
  return {
    s,
    state,
    agent,
    staff: preview.agents,
    stage: null,
    call: null,
    wrap: null,
    drafts: {},
    reason: "",
    waiting: [],
    pending: false,
    post: async () => true,
    onEvent: async () => ({ ok: true }),
    retryFinished: () => {},
    finishedMainStatus: "ready",
    softphoneOn: false,
    phone: { muted: false, callId: null, status: "idle" },
    live: false,
    disabled: false,
    now: PREVIEW_NOW,
    allowed: (button) => canUseButton(access.permissions, button),
  };
}

function workStateText(role, stateName) {
  const d = workDesk(role);
  if (stateName === "call" || stateName === "hold") {
    const call = workCall(stateName === "hold" ? { state: "held" } : {});
    d.stage = call;
    d.call = call;
    d.drafts = { [call.id]: { notes: "Prefers morning visits.", outcome: null } };
    d.s.contacts = d.s.contacts.map((c) => ({ ...c }));
  }
  if (stateName === "wrap-up") {
    const call = workCall({ state: "ended", ended_at: "2026-12-24T15:05:10.000Z" });
    d.stage = call;
    d.call = call;
    d.wrap = { id: call.id };
    d.drafts = { [call.id]: { notes: "Prefers morning visits.", outcome: "Resolved" } };
  }
  const drafts = d.drafts;
  const change = () => {};
  const cancelDraft = () => {};
  let markup = renderWithStates(Work, { d, drafts, change, cancelDraft });
  markup += renderToStaticMarkup(
    React.createElement(CallBar, {
      d,
      page: "work",
      onTransfer: () => {},
      staffNote: null,
    }),
  );
  markup += renderToStaticMarkup(React.createElement(Worklist, { d }));
  return screenText(markup);
}

function transferSceneText(sceneId, panel) {
  const built = buildScene(sceneId, PREVIEW_NOW);
  const record = buildRecord({
    call: built.call,
    staff: STAFF,
    lines: LINES,
    presence: presenceAt(PREVIEW_NOW),
    viewerId: built.viewerId,
    now: PREVIEW_NOW,
    panel: built.panel,
  });
  const markup = renderToStaticMarkup(
    React.createElement(TransferScreen, {
      record,
      panel: panel ?? built.panel,
      onPanel: () => {},
      onAction: () => {},
      allowed: (button) => canUseButton(adminAccess.permissions, button),
    }),
  );
  return screenText(markup);
}

function callbackOfferText(role) {
  const access = role === "admin" ? adminAccess : agentAccess;
  const offer = callbackOfferView(
    makePreviewState({ now: PREVIEW_NOW, offerMaya: true }),
    PREVIEW_AGENT_ID,
    PREVIEW_NOW,
  );
  assert.ok(offer, "callback offer fixture");
  const markup = renderToStaticMarkup(
    React.createElement(CallbackOfferCard, {
      offer,
      onEvent: () => {},
      allowed: (button) => canUseButton(access.permissions, button),
    }),
  );
  return screenText(markup);
}

test("My work shows plain words as admin and as agent in every call state", () => {
  for (const role of ["admin", "agent"]) {
    for (const stateName of ["ready", "call", "hold", "wrap-up"]) {
      const text = workStateText(role, stateName);
      assert.ok(text.length > 20, `My work ${stateName} rendered for ${role}`);
      assertPlain(text, `My work ${stateName} (${role})`);
    }
    assertPlain(callbackOfferText(role), `My work callback offer (${role})`);
  }
  assert.match(workStateText("agent", "wrap-up"), /Finish wrap-up/);
  assert.match(workStateText("agent", "ready"), /New call/);
  assert.match(workStateText("agent", "ready"), /My phone/);
  assert.match(workStateText("agent", "call"), /Notes/);
  assert.match(workStateText("agent", "call"), /Mute/);
  assert.match(workStateText("agent", "call"), /Hold/);
  assert.match(workStateText("agent", "hold"), /Resume/);
  assert.match(callbackOfferText("agent"), /Callback offer/);
  assert.match(callbackOfferText("agent"), /Decline/);
});

test("My work transfer steps show plain words", () => {
  const steps = [
    ["picker", "transfer"],
    ["picker", "outside"],
    ["offer", null],
    ["private-talk", null],
    ["gate", null],
    ["live", null],
    ["three-way", null],
    ["joining", null],
    ["wrap-up", null],
    ["outside", null],
    ["outside-dialing", null],
    ["outside-waiting", null],
    ["outside-consult", null],
    ["line-dialing", null],
    ["take-caller", null],
    ["owner-lost", null],
  ];
  for (const [sceneId, panel] of steps) {
    const text = transferSceneText(sceneId, panel);
    assert.ok(text.length > 20, `transfer ${sceneId} ${panel ?? ""} rendered`);
    assertPlain(text, `Transfer step ${sceneId}${panel ? ` (${panel})` : ""}`);
  }
});

// ----- Supervisor -----
const Operations = load("components/workspace/Operations.jsx").default;

function supervisorDesk() {
  const t0 = PREVIEW_NOW;
  const iso = (ms) => new Date(ms).toISOString();
  const calls = [
    {
      id: "call_fx_live1",
      state: "bridged",
      direction: "inbound",
      agent_id: "agt_maya",
      queue_id: "q_intake",
      caller_label: "Jordan Alvarez",
      caller_number: "+14155550181",
      destination_number: "+13125550100",
      created_at: iso(t0 - 200000),
      connected_at: iso(t0 - 134000),
      reason: "New home-health intake",
    },
    {
      id: "call_fx_live2",
      state: "held",
      direction: "inbound",
      agent_id: "agt_luis",
      queue_id: "q_referral",
      caller_label: "Riley Nguyen",
      caller_number: "+14155550182",
      destination_number: "+13125550100",
      created_at: iso(t0 - 90000),
      connected_at: iso(t0 - 67000),
      reason: "Referral question",
      supervision: [
        {
          id: "sup_fx_1",
          supervisor_id: "agt_priya",
          name: "Priya Shah",
          mode: "listen",
          target_id: "agt_luis",
          state: "active",
          started_at: iso(t0 - 5000),
          socket: 2,
        },
      ],
    },
    {
      id: "call_fx_wait1",
      state: "queued",
      direction: "inbound",
      queue_id: "q_intake",
      caller_label: "Sam Brooks",
      caller_number: "+14155550183",
      destination_number: "+13125550100",
      created_at: iso(t0 - 41000),
      queue_entered_at: iso(t0 - 41000),
      reason: "Callback requested",
    },
  ];
  const agents = [
    { id: "agt_maya", display_name: "Maya Chen", role_label: "Intake Coordinator", status: "Busy", endpoint_value: "+14155550181", skills: [{ skill: "intake" }] },
    { id: "agt_luis", display_name: "Luis Ortega", role_label: "Referral Coordinator", status: "Busy", endpoint_value: "+14155550182", skills: [{ skill: "referral" }] },
    { id: "agt_priya", display_name: "Priya Shah", role_label: "Triage Nurse", status: "Available", endpoint_value: "+14155550184", skills: [{ skill: "triage" }] },
    { id: "agt_owen", display_name: "Owen Blake", role_label: "Intake Coordinator", status: "Away", endpoint_value: "", skills: [{ skill: "intake" }] },
  ];
  const lines = [
    { id: "q_intake", name: "General Support", skill: "intake", hasStaff: true },
    { id: "q_referral", name: "Billing", skill: "referral", hasStaff: true },
    { id: "q_triage", name: "Tier 2 Triage", skill: "triage", hasStaff: true },
  ];
  const snapshot = {
    calls,
    agents,
    queues: lines,
    lines,
    legs: [],
    callbacks: [],
    contacts: [],
    settings: {},
  };
  const state = {
    supervisionEnabled: true,
    mode: "demo",
    viewer: { id: "person_admin", name: "Avery Admin", role: "admin", agentId: "agt_priya" },
    snapshot,
    testRun: null,
    transfersEnabled: true,
    busyLinesEnabled: true,
  };
  const d = {
    s: snapshot,
    state,
    staff: agents,
    agent: agents[2],
    live: false,
    disabled: false,
    now: t0,
    phone: {},
    recordsStatus: "ready",
    allowed: (button) => canUseButton(adminAccess.permissions, button),
    post: async () => true,
    onEvent: async () => ({ ok: true }),
    refresh: async () => {},
  };
  return d;
}

test("Supervisor screen shows plain words with a listening session open", () => {
  const text = screenText(
    renderWithStates(Operations, { d: supervisorDesk(), history: false }, []),
  );
  assert.match(text, /Live calls/);
  assert.match(text, /Listening/);
  assertPlain(text, "Supervisor");
});

// ----- History with an opened call -----
function historyDesk() {
  const t0 = PREVIEW_NOW;
  const iso = (ms) => new Date(ms).toISOString();
  const call = {
    id: "call_fx_hist_01",
    state: "ended",
    direction: "inbound",
    disposition: "Resolved",
    agent_id: "agt_maya",
    queue_id: "q_intake",
    line_id: "q_intake",
    caller_label: "Jordan Alvarez",
    caller_number: "+14155550181",
    destination_number: "+13125550100",
    reason: "New home-health intake",
    wrap_notes: "Prefers morning visits.",
    created_at: iso(t0 - 900000),
    connected_at: iso(t0 - 870000),
    ended_at: iso(t0 - 780000),
  };
  const lines = [
    { id: "q_intake", name: "General Support", skill: "intake" },
    { id: "q_referral", name: "Billing", skill: "referral" },
  ];
  const agents = [
    { id: "agt_maya", display_name: "Maya Chen", status: "Available", endpvalue: "", endpoint_value: "", skills: [{ skill: "intake" }] },
    { id: "agt_luis", display_name: "Luis Ortega", status: "Available", endpoint_value: "", skills: [{ skill: "referral" }] },
  ];
  const snapshot = {
    calls: [call],
    queues: lines,
    lines,
    agents,
    legs: [
      { id: "leg_fx_1", work_item_id: call.id, leg_role: "customer", state: "ended" },
      { id: "leg_fx_2", work_item_id: call.id, leg_role: "agent", state: "ended" },
    ],
    callbacks: [],
    contacts: [],
    settings: {},
  };
  const state = {
    supervisionEnabled: true,
    mode: "demo",
    viewer: { id: "person_admin", name: "Avery Admin", role: "admin", agentId: "agt_priya" },
    snapshot,
    testRun: null,
  };
  return {
    s: snapshot,
    state,
    staff: agents,
    agent: agents[0],
    live: false,
    disabled: false,
    now: t0,
    phone: {},
    recordsStatus: "ready",
    allowed: (button) => canUseButton(adminAccess.permissions, button),
    post: async () => true,
    onEvent: async () => ({ ok: true }),
    refresh: async () => {},
  };
}

test("History with an opened call shows plain words", () => {
  const text = screenText(
    renderWithStates(
      Operations,
      { d: historyDesk(), history: true, callId: "call_fx_hist_01" },
      [],
    ),
  );
  assert.match(text, /Jordan Alvarez/);
  assert.match(text, /Prefers morning visits\./);
  assert.match(text, /Reference/);
  assertPlain(text, "History opened call");
});

// ----- Reports -----
const Reports = load("components/reports/Reports.jsx").default;
const reportView = await import("../components/reports/view.mjs");

const reportSummaryData = {
  period: "7d",
  from: "2026-12-19",
  to: "2026-12-25",
  zone: "America/New_York",
  goalSeconds: 30,
  asOf: "2026-12-25T18:46:09.306Z",
  calls: 24,
  lines: [
    {
      id: "q_intake",
      name: "General Support",
      offered: 14,
      answered: 12,
      abandoned: 1,
      movedOn: 1,
      callbacks: 1,
      inGoalPct: 92,
      averageWait: 18,
      abandonedPct: 7.1,
      averageHandle: 240,
    },
    {
      id: "q_referral",
      name: "Billing",
      offered: 10,
      answered: 9,
      abandoned: 1,
      movedOn: 0,
      callbacks: 0,
      inGoalPct: 85,
      averageWait: 22,
      abandonedPct: 10,
      averageHandle: 223,
    },
  ],
  lineTotal: {
    offered: 24,
    answered: 21,
    abandoned: 2,
    movedOn: 1,
    callbacks: 1,
    inGoalPct: 89,
    averageWait: 20,
    abandonedPct: 8.3,
    averageHandle: 233,
  },
  people: [
    { id: "agt_maya", name: "Maya Chen", calls: 13, parts: 13, averageHandle: 219, averageWrap: 55, timeOnCallsPct: null },
    { id: "agt_luis", name: "Luis Ortega", calls: 11, parts: 11, averageHandle: 223, averageWrap: 54, timeOnCallsPct: null },
  ],
  outcomes: [
    { name: "Message taken", count: 11 },
    { name: "Referral sent", count: 8 },
    { name: "Resolved", count: 5 },
  ],
};

const emptyReportSummary = {
  ...reportSummaryData,
  calls: 0,
  lines: reportSummaryData.lines.map((line) => ({
    ...line,
    offered: 0,
    answered: 0,
    abandoned: 0,
    movedOn: 0,
    callbacks: 0,
    inGoalPct: null,
    averageWait: null,
    abandonedPct: null,
    averageHandle: null,
  })),
  lineTotal: {
    offered: 0,
    answered: 0,
    abandoned: 0,
    movedOn: 0,
    callbacks: 0,
    inGoalPct: null,
    averageWait: null,
    abandonedPct: null,
    averageHandle: null,
  },
  people: [],
  outcomes: [],
};

const reportListData = {
  measure: "answered",
  scope: "line:q_intake",
  scopeName: "General Support",
  period: "7d",
  from: "2026-12-19",
  to: "2026-12-25",
  zone: "America/New_York",
  value: 12,
  totalCalls: 12,
  totalRows: 12,
  page: 1,
  pages: 1,
  pageSize: 50,
  rows: [
    {
      callId: "fx_report_123",
      partId: "fx_report_123_1",
      at: "2026-12-25T18:23:08.000Z",
      startedAt: "2026-12-25T18:23:01.000Z",
      callerName: "Jordan Alvarez",
      lineName: "General Support",
      agentName: "Maya Chen",
      role: "owner",
      waitSeconds: 7,
      handleSeconds: 119,
      wrapSeconds: 48,
      outcome: "Referral sent",
      finalResult: "Referral sent",
    },
    {
      callId: "fx_report_044",
      partId: "fx_report_044_1",
      at: "2026-12-25T18:14:05.000Z",
      startedAt: "2026-12-25T18:13:56.000Z",
      callerName: "Riley Nguyen",
      lineName: "General Support",
      agentName: "Luis Ortega",
      role: "owner",
      waitSeconds: 9,
      handleSeconds: 360,
      wrapSeconds: 89,
      outcome: "Resolved",
      finalResult: "Resolved",
    },
  ],
};

function reportsText(kind) {
  if (kind === "list") {
    const selection = {
      measure: "answered",
      scope: "line:q_intake",
      scopeName: "General Support",
      label: reportView.measureLabel("answered"),
    };
    const route = { period: "7d", selection, page: 1 };
    const url = reportView.callsUrl("7d", "answered", "line:q_intake", 1);
    return screenText(
      renderWithStates(Reports, { canExport: true }, [
        route,
        { status: "idle", data: null, url: "" },
        0,
        { status: "ready", data: reportListData, url },
        0,
      ]),
    );
  }
  const route = { period: "7d", selection: null, page: 1 };
  const url = reportView.summaryUrl("7d");
  const data = kind === "empty" ? emptyReportSummary : reportSummaryData;
  return screenText(
    renderWithStates(Reports, { canExport: true }, [
      route,
      { status: "ready", data, url },
      0,
      { status: "idle", data: null, url: "" },
      0,
    ]),
  );
}

test("Reports summary, list and empty screens show plain words", () => {
  const summary = reportsText("summary");
  assert.match(summary, /General Support/);
  assert.match(summary, /Offered/);
  assertPlain(summary, "Reports summary");

  const list = reportsText("list");
  assert.match(list, /General Support/);
  assert.match(list, /Open call/);
  assertPlain(list, "Reports list");

  const empty = reportsText("empty");
  assert.match(empty, /No calls in this period\./);
  assertPlain(empty, "Reports empty");
});

// ----- Sign in, first administrator, change password -----
const SignInScreen = load("components/access/SignInScreen.jsx").default;
const FirstAdminScreen = load("components/access/FirstAdminScreen.jsx").default;
const ChangePasswordScreen = load("components/access/ChangePasswordScreen.jsx").default;

test("Sign in screen shows plain words", () => {
  const text = screenText(
    renderWithStates(SignInScreen, { onSignedIn() {}, onFirstAdmin() {} }, [
      "maya",
      "",
      "Enter your username and password.",
      false,
      true,
    ]),
  );
  assert.match(text, /Sign in/);
  assert.match(text, /Username/);
  assertPlain(text, "Sign in");
});

test("First administrator screen shows plain words", () => {
  const text = screenText(
    renderWithStates(FirstAdminScreen, { onCreated() {}, onShowSignIn() {} }, [
      "",
      "",
      "Avery Admin",
      "",
      [{ id: "q_intake", name: "General Support" }],
      true,
      ["q_intake"],
      "",
      false,
      false,
    ]),
  );
  assert.match(text, /Avery Admin|Display name/);
  assertPlain(text, "First administrator");
});

test("Change password screen shows plain words", () => {
  const text = screenText(
    renderWithStates(ChangePasswordScreen, { onChanged() {} }, [
      "",
      "",
      "Password must be at least 8 characters.",
      false,
    ]),
  );
  assert.match(text, /Choose your password/);
  assertPlain(text, "Change password");
});

// ----- Error and message strings in app/api and lib -----
// Strings that never reach a staff screen carry a reason here.
const SKIPPED_ERRORS = [
  {
    file: "lib/center/calls.mjs",
    text: "call_required",
    reason: "Internal refusal code; the pause route checks first and shows plain 'A call is required.'",
  },
  {
    file: "lib/center/edge/vendor/superjson/transformer.js",
    text: "Trying to deserialize unknown class '${a[1]}' - check https://github.com/blitz-js/superjson/issues/116#issuecomment-773996564",
    reason: "Vendored third-party codec library; internal deserialize error, never shown on a staff screen",
  },
  {
    file: "lib/center/edge/local.mjs",
    text: "process.env.${name} is not available inside an actor; use the actor env settings instead",
    reason: "Runtime log only; never sent to a staff screen",
  },
  {
    file: "lib/center/telnyx-commands.mjs",
    text: "telnyx command not handled: ${String(type)}",
    reason: "Internal command log only; never sent to a staff screen",
  },
  {
    file: "lib/center/webhooks.mjs",
    text: "no plan for webhook event ${mapped.type}",
    reason: "Webhook handler log only; never sent to a staff screen",
  },
  {
    file: "lib/features.mjs",
    text: "${definition.title} is disabled on this server.",
    reason: "Hidden preview/feature routes only; return 404 in live and no staff screen calls them",
  },
  {
    file: "lib/operator-gate.mjs",
    text: "Person login needs a private CC_SESSION_SECRET (missing or public fallback). Refusing to start.",
    reason: "Startup refusal before the server listens; sign-in page uses plain words",
  },
  {
    file: "lib/operator-gate.mjs",
    text: "Person login needs a private CC_SESSION_SECRET (missing or public fallback).",
    reason: "Startup secret error; sign-in page uses plain words",
  },
  {
    file: "lib/recording/transcribe-telnyx.mjs",
    text: "Telnyx transcription API key is not set",
    reason: "Internal transcription worker error; caught and stored as the plain transcript failure",
  },
  {
    file: "lib/recording/transcribe-telnyx.mjs",
    text: "Telnyx transcription needs a fetch function",
    reason: "Internal transcription worker error; caught and stored as the plain transcript failure",
  },
  {
    file: "lib/recording/transcribe-telnyx.mjs",
    text: "transcription returned bad JSON: ${scrub(raw.slice(0, 160))}",
    reason: "Internal transcription worker error; caught and stored as the plain transcript failure",
  },
  {
    file: "lib/softphone-client/protocol.mjs",
    text: "media payload must be 160 bytes",
    reason: "Internal media frame check; caught and dropped in the client, never shown",
  },
  {
    file: "lib/softphone-client/tokens.mjs",
    text: "Token response is incomplete.",
    reason: "Internal token poll state; only the plain terminal message is shown",
  },
  {
    file: "lib/softphone-client/tokens.mjs",
    text: "WebSocket is not available",
    reason: "Internal client error; caught into client state, never shown",
  },
  {
    file: "lib/telnyx-client.mjs",
    text: "TELNYX_API_BASE_URL is not a valid URL",
    reason: "Installer/transport config error; logs only or translated before a staff screen",
  },
  {
    file: "lib/telnyx-client.mjs",
    text: "TELNYX_API_BASE_URL override is only allowed for a loopback QA server",
    reason: "Installer/test transport config error; never shown on a staff screen",
  },
  {
    file: "lib/telnyx-client.mjs",
    text: "Telnyx API ${method} ${path} timed out",
    reason: "Internal transport error; callers translate before showing staff or log only",
  },
  {
    file: "lib/telnyx-client.mjs",
    text: "Telnyx API ${method} ${path} failed: ${detail}",
    reason: "Internal transport error; callers translate before showing staff or log only",
  },
  {
    file: "lib/telnyx-client.mjs",
    text: "Fax media host is not an allowlisted Telnyx host",
    reason: "Evaluation-only fax transport guard; not part of staff screens",
  },
  {
    file: "lib/watch.mjs",
    text: "Telnyx call status check timed out",
    reason: "Internal watchdog timeout; converted to a safe code and not stored or shown",
  },
];

function sourceFiles(dir) {
  const out = [];
  for (const name of readdirSync(dir)) {
    const full = path.join(dir, name);
    if (statSync(full).isDirectory()) out.push(...sourceFiles(full));
    else if (/\.(js|mjs)$/.test(name)) out.push(full);
  }
  return out;
}

function errorStrings(file) {
  const src = readFileSync(file, "utf8");
  const found = [];
  const patterns = [
    /\berror:\s*(["'`])((?:\\.|(?!\1)[^\\])*?)\1/g,
    /\bmessage:\s*(["'`])((?:\\.|(?!\1)[^\\])*?)\1/g,
    /new Error\(\s*(["'`])((?:\\.|(?!\1)[^\\])*?)\1/g,
  ];
  for (const pattern of patterns) {
    for (const match of src.matchAll(pattern)) found.push(match[2]);
  }
  return found;
}

test("Error and message strings in app/api and lib use plain words", () => {
  const unresolved = [];
  for (const base of ["app/api", "lib"]) {
    for (const file of sourceFiles(path.join(root, base))) {
      const rel = path.relative(root, file).split(path.sep).join("/");
      for (const text of errorStrings(file)) {
        const hits = technicalHits(text);
        if (hits.length === 0) continue;
        const skipped = SKIPPED_ERRORS.some(
          (entry) => entry.file === rel && entry.text === text && entry.reason,
        );
        if (!skipped) unresolved.push(`${rel}: ${JSON.stringify(text)} (${hits.join(", ")})`);
      }
    }
  }
  assert.deepEqual(unresolved, [], "Unresolved technical error strings");
});
