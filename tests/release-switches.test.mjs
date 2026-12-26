// Release switches: the release values are person sign-in ON and transfers,
// busy lines, call backs and supervision OFF. This file sets its own
// environment so it runs the same in every suite.
import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { existsSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

process.env.CC_PERSON_LOGIN = "1";
process.env.CC_TRANSFERS = "0";
process.env.CC_BUSY_LINES = "0";
process.env.CC_CALLBACKS = "0";
process.env.CC_SUPERVISION = "0";
process.env.CC_LOCAL_DB_PATH = ":memory:";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

const RELEASE = {
  CC_PERSON_LOGIN: "1",
  CC_TRANSFERS: "0",
  CC_BUSY_LINES: "0",
  CC_CALLBACKS: "0",
  CC_SUPERVISION: "0",
};

function tomlSwitchValues(file, section) {
  const text = readFileSync(path.join(root, file), "utf8");
  const start = text.indexOf(section);
  assert.notEqual(start, -1, `${file} has ${section}`);
  const rest = text.slice(start + section.length);
  const next = rest.search(/\n\[/);
  const block = next === -1 ? rest : rest.slice(0, next);
  const values = {};
  const counts = {};
  for (const match of block.matchAll(/^\s*(CC_[A-Z_]+)\s*=\s*"([^"]*)"\s*$/gm)) {
    const [, name, value] = match;
    if (!(name in RELEASE)) continue;
    counts[name] = (counts[name] || 0) + 1;
    values[name] = value;
  }
  for (const name of Object.keys(RELEASE)) {
    assert.equal(counts[name], 1, `${file} lists ${name} once`);
  }
  return values;
}

test("release: func.toml and relay/telnyx.toml have exactly the five release values", () => {
  const func = tomlSwitchValues("func.toml", "[env_vars]");
  const relay = tomlSwitchValues("relay/telnyx.toml", "[env_vars.shared]");
  assert.deepEqual(func, RELEASE);
  assert.deepEqual(relay, RELEASE);
});

// ----- Part 2: screens rendered with the release values -----
const require = createRequire(import.meta.url);
const swc = require("next/dist/build/swc");
const React = require("react");
const { renderToStaticMarkup } = require("react-dom/server");
const jsxRuntime = require("react/jsx-runtime");
const { canUseButton, permissionsForRole } = await import("../lib/access.mjs");
const { stateForViewer } = await import("../lib/center/reads.mjs");
const { setupSectionsFor } = await import("../components/workspace/setup-sections.mjs");
const { STARTING_ROLES, PERMISSION_CHOICES } = await import("../lib/roles.mjs");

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
      for (const candidate of [base, base + ".jsx", base + ".mjs", base + ".js", base + ".css"]) {
        if (existsSync(candidate) && statSync(candidate).isFile()) return loadFile(candidate);
      }
    }
    return require(id);
  };
  new Function("require", "module", "exports", code)(localRequire, module, module.exports);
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

function buttonTexts(markup) {
  const out = [];
  for (const match of markup.matchAll(/<button\b[^>]*>([\s\S]*?)<\/button>/gi)) {
    out.push(screenText(match[1]));
  }
  return out;
}

const FORBIDDEN_BUTTON = /\b(listen|coach|join|transfer|bring)\b/i;

function assertNoForbiddenButtons(markup, where) {
  const hits = buttonTexts(markup).filter((label) => FORBIDDEN_BUTTON.test(label));
  assert.deepEqual(hits, [], `${where} has no listening or transfer buttons`);
}

const NOW = Date.parse("2026-12-25T15:00:00.000Z");
const iso = (ms = NOW) => new Date(ms).toISOString();
const adminAccess = {
  person: { id: "person_admin", role: "admin", display_name: "Avery Admin", username: "avery" },
  permissions: permissionsForRole([], "admin"),
  role_name: "admin",
  onSignedOut() {},
};

const releaseState = await stateForViewer(
  { read: () => ({ snapshot: { settings: {} } }) },
  null,
  { light: true },
);

function releaseFlags(snapshot, extra = {}) {
  return {
    mode: "demo",
    viewer: { id: "person_admin", name: "Avery Admin", role: "admin", agentId: "agt_priya" },
    snapshot,
    testRun: null,
    transfersEnabled: releaseState.transfersEnabled,
    busyLinesEnabled: releaseState.busyLinesEnabled,
    supervisionEnabled: releaseState.supervisionEnabled,
    callbacksEnabled: releaseState.callbacksEnabled,
    ...extra,
  };
}

function releaseAllowed(button) {
  const transfersOn = releaseState.transfersEnabled !== false;
  if (
    !transfersOn &&
    (button === "callTransfer" || button === "callTransferOutside" || button === "callBringIn")
  ) {
    return false;
  }
  return canUseButton(adminAccess.permissions, button);
}

function supervisorDesk() {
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
      created_at: iso(NOW - 200000),
      connected_at: iso(NOW - 134000),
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
      created_at: iso(NOW - 90000),
      connected_at: iso(NOW - 67000),
      supervision: [
        {
          id: "sup_fx_1",
          supervisor_id: "agt_priya",
          name: "Priya Shah",
          mode: "listen",
          target_id: "agt_luis",
          state: "active",
          started_at: iso(NOW - 5000),
          socket: 2,
        },
      ],
    },
  ];
  const agents = [
    { id: "agt_maya", display_name: "Maya Chen", role_label: "Intake Coordinator", status: "Busy", endpoint_value: "+14155550181", skills: [{ skill: "intake" }] },
    { id: "agt_luis", display_name: "Luis Ortega", role_label: "Referral Coordinator", status: "Busy", endpoint_value: "+14155550182", skills: [{ skill: "referral" }] },
    { id: "agt_priya", display_name: "Priya Shah", role_label: "Triage Nurse", status: "Available", endpoint_value: "+14155550184", skills: [{ skill: "triage" }] },
  ];
  const lines = [
    { id: "q_intake", name: "General Support", skill: "intake", hasStaff: true },
    { id: "q_referral", name: "Billing", skill: "referral", hasStaff: true },
  ];
  const snapshot = { calls, agents, queues: lines, lines, legs: [], callbacks: [], contacts: [], settings: {} };
  return {
    s: snapshot,
    state: releaseFlags(snapshot),
    staff: agents,
    agent: agents[2],
    live: false,
    disabled: false,
    now: NOW,
    phone: {},
    recordsStatus: "ready",
    allowed: (button) => canUseButton(adminAccess.permissions, button),
    post: async () => true,
    onEvent: async () => ({ ok: true }),
    refresh: async () => {},
  };
}

function liveDesk() {
  const call = {
    id: "call_fx_live_call",
    state: "bridged",
    direction: "inbound",
    agent_id: "agt_maya",
    queue_id: "q_intake",
    caller_label: "Jordan Alvarez",
    caller_number: "+14155550181",
    destination_number: "+13125550100",
    created_at: iso(NOW - 60000),
    connected_at: iso(NOW - 50000),
    queue_entered_at: iso(NOW - 60000),
    transfer: null,
    joining: null,
    disposition: null,
    parts: [
      { id: "part_1", agent_id: "agt_maya", name: "Maya Chen", role: "owner", started_at: iso(NOW - 50000), ended_at: null },
    ],
  };
  const agents = [
    { id: "agt_maya", display_name: "Maya Chen", role_label: "Intake Coordinator", status: "Busy", endpoint_value: "+14155550181", skills: [{ skill: "intake" }] },
    { id: "agt_luis", display_name: "Luis Ortega", role_label: "Referral Coordinator", status: "Available", endpoint_value: "+14155550182", skills: [{ skill: "referral" }] },
  ];
  const lines = [{ id: "q_intake", name: "General Support", skill: "intake", hasStaff: true }];
  const snapshot = { calls: [call], agents, queues: lines, lines, legs: [], callbacks: [], contacts: [], settings: {} };
  return {
    s: snapshot,
    state: releaseFlags(snapshot),
    agent: agents[0],
    staff: agents,
    stage: call,
    call,
    wrap: null,
    drafts: {},
    reason: "",
    waiting: [],
    pending: false,
    post: async () => true,
    onEvent: async () => ({ ok: true }),
    retryFinished: () => {},
    softphoneOn: false,
    phone: { muted: false, callId: null, status: "idle" },
    live: false,
    disabled: false,
    now: NOW,
    allowed: (button) => canUseButton(adminAccess.permissions, button),
  };
}

test("release: UI state has transfers, busy lines, callbacks and supervision off", () => {
  assert.equal(releaseState.transfersEnabled, false);
  assert.equal(releaseState.busyLinesEnabled, false);
  assert.equal(releaseState.supervisionEnabled, false);
  assert.equal(releaseState.callbacksEnabled, false);
  assert.deepEqual(releaseState.switches, {
    personLogin: true,
    transfers: false,
    busyLines: false,
    supervision: false,
    callbacks: false,
  });
});

test("release: Supervisor shows no Listen, Coach, Join, Transfer or Bring in buttons", () => {
  const Operations = load("components/workspace/Operations.jsx").default;
  const SupervisionBar = load("components/supervision/SupervisionBar.jsx").default;
  const { barView, liveCallRows } = require(path.join(root, "components/supervision/wire.mjs"));
  const d = supervisorDesk();
  const operations = renderWithStates(Operations, { d, history: false }, []);
  assertNoForbiddenButtons(operations, "Supervisor");
  const text = screenText(operations);
  assert.match(text, /Staff now/);
  assert.doesNotMatch(text, /Live calls/);
  const bar = renderToStaticMarkup(React.createElement(SupervisionBar, { d }));
  assert.equal(bar, "");
  assert.equal(barView(d.state, { allowed: d.allowed, viewer: d.state.viewer, now: NOW }), null);
  assert.deepEqual(liveCallRows(d.state, { allowed: d.allowed, viewer: d.state.viewer, now: NOW }), {
    visible: false,
    rows: [],
    count: 0,
  });
});

test("release: live call and transfer screens show no Transfer or Bring in buttons", () => {
  const CallBar = load("components/workspace/CallBar.jsx").default;
  const TransferScreen = load("components/transfers/TransferScreen.jsx").default;
  const { buildScene, STAFF, LINES, presenceAt } = require(path.join(root, "tests/helpers/transfer-fixtures.mjs"));
  const { buildRecord } = require(path.join(root, "components/transfers/record.mjs"));
  const { describeBar } = require(path.join(root, "components/workspace/bar.mjs"));

  const d = liveDesk();
  const live = describeBar({ kind: "live", d, page: "work" });
  assert.equal(live.buttons.some((button) => button.name === "transfer"), false);
  const callbar = renderToStaticMarkup(
    React.createElement(CallBar, { d, page: "work", onTransfer: () => {}, staffNote: null }),
  );
  assertNoForbiddenButtons(callbar, "live call");
  const liveText = screenText(callbar);
  assert.match(liveText, /Hang up/);

  for (const sceneId of ["picker", "private-talk"]) {
    const built = buildScene(sceneId, NOW);
    const record = buildRecord({
      call: built.call,
      staff: STAFF,
      lines: LINES,
      presence: presenceAt(NOW),
      viewerId: built.viewerId,
      now: NOW,
      panel: built.panel,
      allowed: releaseAllowed,
    });
    const markup = renderToStaticMarkup(
      React.createElement(TransferScreen, {
        record,
        panel: built.panel,
        onPanel: () => {},
        onAction: () => {},
        allowed: releaseAllowed,
      }),
    );
    assertNoForbiddenButtons(markup, `Transfer screen (${sceneId})`);
    const text = screenText(markup);
    assert.ok(text.length > 20, `Transfer screen (${sceneId}) rendered`);
  }
});

function settingsDesk() {
  const lines = [
    {
      id: "q_intake",
      name: "General Support",
      skill: "intake",
      max_wait_seconds: 600,
      max_waiting: 2,
      business_hours: { days: [1, 2, 3, 4, 5], open: "08:00", close: "18:00", timezone: "UTC" },
    },
  ];
  const snapshot = {
    settings: { fromNumber: "+14155550100", connectionId: "app_1", autoRing: true },
    queues: lines,
    lines,
    calls: [],
    callbacks: [],
    contacts: [],
    testRun: null,
  };
  return {
    s: snapshot,
    state: releaseFlags(snapshot, { lines }),
    agent: null,
    staff: [],
    post: async () => true,
    live: false,
    disabled: false,
    call: null,
    wrap: null,
    softphoneOn: false,
    now: NOW,
  };
}

const settingsConfig = {
  listsChecked: true,
  phoneNumbers: [{ id: "num_1", phone_number: "+14155550100", connection_id: "app_1" }],
  callControlApplications: [{ id: "app_1", name: "Front desk" }],
  phoneSystem: { status: "working", message: "Working", contact: "Dana Support" },
};

test("release: Setup hides line limits and waiting-callback settings but keeps admin menus, roles, activity and reports", () => {
  const Settings = load("components/workspace/Settings.jsx").default;
  const MenuPage = load("components/menu/MenuPage.jsx").default;
  const RolesPanel = load("components/access/RolesPanel.jsx").default;
  const ActivityLog = load("components/access/ActivityLog.jsx").default;
  const Reports = load("components/reports/Reports.jsx").default;
  const reportView = require(path.join(root, "components/reports/view.mjs"));
  const d = settingsDesk();
  const sections = setupSectionsFor(adminAccess, { busyLines: d.state.busyLinesEnabled !== false });
  assert.deepEqual(sections, ["general", "people", "roles", "phone-menu", "call-recording", "activity"]);

  const markup = renderWithStates(
    Settings,
    { d, privacy: false, dirtyRef: { current: false }, access: adminAccess, section: "general" },
    [settingsConfig, 0, false, {}, "", null],
  );
  const text = screenText(markup);
  for (const label of ["General", "People", "Roles", "Phone menu", "Call recording", "Activity log"]) {
    assert.match(text, new RegExp(label), `Setup nav keeps ${label}`);
  }
  assert.equal(markup.includes("#setup/lines"), false, "Setup nav has no Lines link");
  for (const hidden of [
    "Longest wait",
    "Most waiting",
    "Most callers allowed to wait",
    "Offer a call back again",
    "Move to another line",
    "After-hours message",
    "Open hours",
    "Save line",
  ]) {
    assert.equal(text.includes(hidden), false, `Setup hides ${hidden}`);
  }

  const lineAttempt = renderWithStates(
    Settings,
    { d, privacy: false, dirtyRef: { current: false }, access: adminAccess, section: "lines" },
    [settingsConfig, 0, false, {}, "", null],
  );
  const lineText = screenText(lineAttempt);
  assert.equal(lineText.includes("Longest wait"), false);
  assert.equal(lineText.includes("Save line"), false);

  const menuLines = [{ id: "q_intake", name: "General Support", hasStaff: true, afterHoursMessage: "" }];
  const menuContent = {
    greeting: "Thank you for calling Contact Center.",
    keys: [
      { digit: "1", words: "to speak with someone", when: "first", ending: { kind: "line", lineId: "q_intake" } },
      { digit: "4", words: "to request a callback", when: "later", ending: { kind: "callback", lineId: "q_intake" } },
    ],
    silence: { lineId: "q_intake" },
  };
  const menuNumber = {
    number: "+14155550190",
    label: "Main line",
    rev: 4,
    live: { version: 2, content: menuContent, by: "Maya Chen", at: iso(NOW), starting: false, problems: [], fallback: false },
    draft: null,
    versions: [],
  };
  const menu = screenText(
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
        onSelectNumber: () => {},
        onSelectKey: () => {},
        onChange: () => {},
        onSaveDraft: () => {},
        onDiscardDraft: () => {},
        onPublish: () => {},
        onReload: () => {},
        onPutBack: () => {},
        onView: () => {},
        onCloseStopped: () => {},
      }),
    ),
  );
  assert.match(menu, /Phone menu/);
  assert.match(menu, /General Support/);
  assert.match(menu, /callback/i);

  const rolePeople = [
    { id: "person_1", display_name: "Maya Agent", role: "agent", active: true },
    { id: "person_2", display_name: "Avery Admin", role: "admin", active: true },
  ];
  const roles = screenText(
    renderWithStates(RolesPanel, { onSignedOut() {} }, [
      [...STARTING_ROLES],
      PERMISSION_CHOICES,
      rolePeople,
      false, "", "", "", false, "", false, "", "", [], "", "", null, 0, null,
    ]),
  );
  assert.match(roles, /Roles/);
  assert.match(roles, /Admin/);

  const entries = [
    {
      id: "entry_1",
      at: iso(NOW),
      personName: "Avery Admin",
      sentence: "Changed who answers the General Support line.",
      type: "Setup",
    },
  ];
  const activity = screenText(
    renderWithStates(ActivityLog, { onSignedOut() {} }, [
      { person: "", type: "", when: "any" },
      entries,
      [{ id: "person_1", name: "Avery Admin" }],
      ["Setup"],
      "",
      false, false, "", "", 0,
    ]),
  );
  assert.match(activity, /Activity log/);
  assert.match(activity, /Changed who answers the General Support line/);

  const route = { period: "7d", selection: null, page: 1 };
  const summary = {
    period: "7d",
    from: "2026-12-19",
    to: "2026-12-25",
    zone: "America/New_York",
    goalSeconds: 30,
    asOf: iso(NOW),
    calls: 2,
    lines: [
      {
        id: "q_intake",
        name: "General Support",
        offered: 2,
        answered: 2,
        abandoned: 0,
        movedOn: 0,
        callbacks: 0,
        inGoalPct: 100,
        averageWait: 10,
        abandonedPct: 0,
        averageHandle: 120,
      },
    ],
    lineTotal: {
      offered: 2,
      answered: 2,
      abandoned: 0,
      movedOn: 0,
      callbacks: 0,
      inGoalPct: 100,
      averageWait: 10,
      abandonedPct: 0,
      averageHandle: 120,
    },
    people: [{ id: "agt_maya", name: "Maya Chen", calls: 2, parts: 2, averageHandle: 120, averageWrap: 30, timeOnCallsPct: null }],
    outcomes: [{ name: "Resolved", count: 2 }],
  };
  const url = reportView.summaryUrl("7d");
  const reports = screenText(
    renderWithStates(Reports, { canExport: true }, [
      route,
      { status: "ready", data: summary, url },
      0,
      { status: "idle", data: null, url: "" },
      0,
    ]),
  );
  assert.match(reports, /General Support/);
  assert.match(reports, /Reports|Offered/);
});

// ----- Part 3: server refusals with the release values -----
const CALL_ID = "call_release";
const MAYA = "agt_maya";
const LUIS = "agt_luis";
const PRIYA = "agt_priya";
const { seedCallRecords } = await import("../lib/center/calls.mjs");

function releaseRecords() {
  const records = seedCallRecords({ settings: { softphone: true, autoRing: false, mode: "demo" } });
  records[`call:${CALL_ID}`] = {
    id: CALL_ID,
    state: "bridged",
    direction: "inbound",
    agent_id: MAYA,
    queue_id: "q_intake",
    caller_label: "Jordan Alvarez",
    caller_number: "+14155550181",
    connected_at: iso(NOW - 5000),
    created_at: iso(NOW - 5000),
    queue_entered_at: iso(NOW - 5000),
    disposition: null,
    transfer: null,
    joining: null,
    parts: [
      {
        id: `part_${CALL_ID}_1`,
        seq: 1,
        agent_id: MAYA,
        name: "Maya Chen",
        role: "owner",
        started_at: iso(NOW - 5000),
        ended_at: null,
        end_reason: null,
        preset: null,
        outcome: null,
        recorded_at: null,
        became_owner_at: iso(NOW - 5000),
      },
    ],
  };
  for (const id of [MAYA, LUIS, PRIYA]) {
    records[`presence:${id}`] = {
      tab: "t1",
      ready: true,
      mic: "granted",
      last_seen_ms: NOW,
      updated_at: iso(NOW),
    };
  }
  return records;
}

function serverEvents() {
  return [
    {
      type: "transfer.start",
      action: "call:own",
      event: {
        type: "transfer.start",
        callId: CALL_ID,
        agentId: MAYA,
        kind: "talk_first",
        target: { kind: "agent", id: LUIS, label: "Luis Ortega" },
      },
    },
    {
      type: "transfer.bringIn",
      action: "call:own",
      event: {
        type: "transfer.bringIn",
        callId: CALL_ID,
        agentId: MAYA,
        targetId: LUIS,
      },
    },
    {
      type: "transfer.bringEveryoneIn",
      action: "call:own",
      event: {
        type: "transfer.bringEveryoneIn",
        callId: CALL_ID,
        agentId: MAYA,
        transferId: "tr_release_1",
      },
    },
    {
      type: "supervision.start",
      action: "call:listen",
      event: {
        type: "supervision.start",
        callId: CALL_ID,
        supervisorId: LUIS,
        actorId: LUIS,
        userId: "person_admin",
        role: "admin",
        name: "Luis Ortega",
      },
    },
    {
      type: "supervision.mode",
      action: "call:listen",
      event: {
        type: "supervision.mode",
        callId: CALL_ID,
        sessionId: "sv_release_1",
        mode: "coach",
        targetId: MAYA,
        actorId: LUIS,
        supervisorId: LUIS,
      },
    },
  ];
}

test("release: Center plans refuse transfer, bring-everyone-in and listening with no changes", async () => {
  const { transferPlans } = await import("../lib/center/transfers.mjs");
  const { supervisionPlans } = await import("../lib/center/supervision.mjs");
  const plans = { ...transferPlans(), ...supervisionPlans() };
  for (const { type, event } of serverEvents()) {
    const outcome = plans[type]({}, event, NOW);
    assert.equal(outcome.result.ok, false, `${type} refused`);
    assert.equal(
      outcome.result.error,
      type.startsWith("transfer.") ? "transfers_off" : "off",
      `${type} refusal code`,
    );
    assert.deepEqual(outcome.changes, {}, `${type} changes no record`);
    assert.deepEqual(outcome.keys, [], `${type} saves no key`);
    assert.deepEqual(outcome.commands, [], `${type} sends no command`);
  }
});

test("release: Center submit refuses transfer, bring-everyone-in and listening and changes no record", async () => {
  const { openCenter } = await import("../lib/center/center.mjs");
  const { MemoryStore } = await import("../lib/center/store.mjs");
  const { callPlans } = await import("../lib/center/calls.mjs");
  const { transferPlans } = await import("../lib/center/transfers.mjs");
  const { supervisionPlans } = await import("../lib/center/supervision.mjs");
  const store = new MemoryStore({ records: releaseRecords(), version: 1 });
  const center = await openCenter({
    store,
    plans: { ...callPlans(), ...transferPlans(), ...supervisionPlans() },
    clock: () => NOW,
  });
  const beforeVersion = center.version;
  const before = JSON.stringify(center.read()[`call:${CALL_ID}`]);
  for (const [index, { type, event }] of serverEvents().entries()) {
    const turn = await center.submit({ ...event, id: `release-refuse-${index}` });
    assert.equal(turn.result.ok, false, `${type} refused`);
    assert.equal(
      turn.result.error,
      type.startsWith("transfer.") ? "transfers_off" : "off",
      `${type} refusal code`,
    );
    assert.equal(center.version, beforeVersion, `${type} did not change the version`);
    assert.equal(JSON.stringify(center.read()[`call:${CALL_ID}`]), before, `${type} changed no call`);
  }
  const loaded = await store.load();
  assert.equal(loaded.version, 1);
  assert.equal(loaded.records[`call:${CALL_ID}`].transfer, null);
  assert.equal(loaded.records[`call:${CALL_ID}`].supervision, undefined);
});

// ----- Part 4: a published phone menu works with the release values -----
function publishedMenuRecords() {
  const records = seedCallRecords({
    settings: { softphone: true, autoRing: false, mode: "demo" },
  });
  const number = "+12028675300";
  const content = {
    greeting: "Thank you for calling the release menu.",
    keys: [
      {
        digit: "1",
        words: "for referrals",
        when: "first",
        ending: { kind: "line", lineId: "q_referral" },
      },
      {
        digit: "4",
        words: "to request a callback",
        when: "later",
        ending: { kind: "callback", lineId: "q_triage" },
      },
    ],
    silence: { lineId: "q_intake" },
  };
  records[`menu:${number}`] = {
    number,
    rev: 1,
    live: {
      version: 1,
      content,
      by: "Maya Chen",
      at: iso(NOW),
      starting: false,
      problems: [],
      fallback: false,
    },
    draft: null,
    versions: [],
  };
  return { records, number };
}

test("release: a call with a published menu routes key 1 to its line and key 4 to a callback", async () => {
  const { openCenter } = await import("../lib/center/center.mjs");
  const { MemoryStore } = await import("../lib/center/store.mjs");
  const { callPlans } = await import("../lib/center/calls.mjs");
  const { callbacksEnabled, transfersEnabled, busyLinesEnabled, supervisionEnabled } = await import(
    "../lib/access.mjs"
  );
  assert.equal(callbacksEnabled(), false);
  assert.equal(transfersEnabled(), false);
  assert.equal(busyLinesEnabled(), false);
  assert.equal(supervisionEnabled(), false);
  const { records, number } = publishedMenuRecords();
  const center = await openCenter({
    store: new MemoryStore({ records, version: 1 }),
    plans: callPlans(),
    clock: () => NOW,
  });
  async function dialMenu(digits, callControlId) {
    const started = await center.submit({
      internal: true,
      type: "call.inboundInitiated",
      callControlId,
      from: "+14155550186",
      to: number,
      now: NOW,
    });
    assert.equal(started.result.ok, true, JSON.stringify(started.result));
    const callId = started.result.sessionId;
    const answered = await center.submit({
      internal: true,
      type: "call.inboundAnswered",
      callId,
      callControlId,
      now: NOW,
    });
    assert.equal(answered.result.ok, true, JSON.stringify(answered.result));
    const gathered = await center.submit({
      internal: true,
      type: "call.gatherEnded",
      callId,
      digits,
      attempt: 0,
      now: NOW,
    });
    assert.equal(gathered.result.ok, true, JSON.stringify(gathered.result));
    return { callId, gathered };
  }

  const one = await dialMenu("1", "cc-release-menu-1");
  assert.equal(one.gathered.result.routed_by, "1");
  const oneCall = center.read()[`call:${one.callId}`];
  assert.equal(oneCall.state, "queued");
  assert.equal(oneCall.queue_id, "q_referral");
  assert.equal(oneCall.callback_id, null);

  const four = await dialMenu("4", "cc-release-menu-4");
  assert.equal(four.gathered.result.routed_by, "4");
  const ended = center.read()[`history:${four.callId}`]?.call;
  assert.equal(ended?.state, "ended");
  assert.equal(ended?.disposition, "Callback requested");
  const callbacks = Object.entries(center.read())
    .filter(([key]) => key.startsWith("callback:"))
    .map(([, callback]) => callback);
  assert.equal(callbacks.length, 1);
  assert.equal(callbacks[0].status, "pending");
  assert.equal(callbacks[0].phone, "+14155550186");
  assert.equal(callbacks[0].queue_id, "q_triage");
  assert.equal(callbacks[0].skill, "triage");
  assert.equal(callbacks[0].source, "ivr");
  assert.equal(callbacks[0].source_call_id, four.callId);
});

// ----- Part 3 (continued): straight to the Center press route -----
test("release: Center press route refuses transfer, bring-everyone-in and listening and changes no record", async () => {
  const { openApp, closeApp } = await import("../lib/center/app.mjs");
  const { MemoryStore } = await import("../lib/center/store.mjs");
  const { personFixture } = await import("./helpers/person.mjs");
  const owner = personFixture({ username: "release.owner", role: "admin", staffId: MAYA, now: NOW });
  const supervisor = personFixture({
    username: "release.supervisor",
    role: "admin",
    staffId: LUIS,
    now: NOW,
  });
  const app = await openApp({
    store: new MemoryStore({
      records: { ...releaseRecords(), ...owner.records, ...supervisor.records },
      version: 1,
    }),
    clock: () => NOW,
    start: false,
  });
  try {
    const beforeVersion = app.center.version;
    const before = JSON.stringify(app.center.read()[`call:${CALL_ID}`]);
    for (const { type, action, event } of serverEvents()) {
      const isTransfer = type.startsWith("transfer.");
      const actor = isTransfer ? owner : supervisor;
      const pressed = await app.press({
        sessionId: actor.sessionId,
        action,
        agentId: isTransfer ? MAYA : LUIS,
        event,
      });
      assert.equal(pressed.ok, false, `${type} refused through press route`);
      assert.equal(pressed.status, 409, `${type} status`);
      assert.equal(
        pressed.code,
        type.startsWith("transfer.") ? "transfers_off" : "off",
        `${type} refusal code`,
      );
      assert.equal(app.center.version, beforeVersion, `${type} did not change the version`);
      assert.equal(JSON.stringify(app.center.read()[`call:${CALL_ID}`]), before, `${type} changed no call`);
    }
  } finally {
    await closeApp();
  }
});
