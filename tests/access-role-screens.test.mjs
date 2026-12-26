import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { existsSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { canUseButton, permissionsForRole } from "../lib/access.mjs";
import { describeBar } from "../components/workspace/bar.mjs";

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

const rootFile = (...parts) => path.join(root, ...parts);
const TransferScreen = loadFile(rootFile("components/transfers/TransferScreen.jsx")).default;
const CallbacksList = loadFile(rootFile("components/lines/CallbacksList.jsx")).default;
const CallbackOfferCard = loadFile(rootFile("components/lines/CallbackOfferCard.jsx")).default;
const CallbackNotice = loadFile(rootFile("components/lines/CallbackNotice.jsx")).default;
const LineLimitsForm = loadFile(rootFile("components/lines/LineLimitsForm.jsx")).default;
const { buildRecord } = require(rootFile("components/transfers/record.mjs"));
const { buildScene, STAFF, LINES, presenceAt } = require(rootFile("tests/helpers/transfer-fixtures.mjs"));
const { makePreviewState, PREVIEW_NOW } = require(rootFile("components/lines/fixtures.mjs"));

const NOW = Date.parse("2026-12-24T12:00:00.000Z");
const allow = (role) => (button) => canUseButton(permissionsForRole([], role), button);
const render = (Component, props) =>
  renderToStaticMarkup(React.createElement(Component, props));
const buttonTexts = (markup) =>
  [...markup.matchAll(/<button\b[^>]*>([\s\S]*?)<\/button>/g)].map((m) =>
    m[1].replace(/<[^>]+>/g, "").replace(/\s+/g, " ").trim(),
  );

function pickerRecord() {
  const built = buildScene("picker", NOW);
  return buildRecord({
    call: built.call,
    staff: STAFF,
    lines: LINES,
    presence: presenceAt(NOW),
    viewerId: built.viewerId,
    now: NOW,
    panel: "transfer",
  });
}

test("transfer panel and outside panel show only role-allowed actions", () => {
  const record = pickerRecord();
  const allowedAgent = render(TransferScreen, {
    record,
    panel: "transfer",
    onPanel: () => {},
    onAction: () => {},
    allowed: allow("agent"),
  });
  for (const label of ["Talk first", "Send straight", "Bring in"]) {
    assert.ok(buttonTexts(allowedAgent).includes(label), `agent sees ${label}`);
  }
  assert.ok(allowedAgent.includes("Call an outside number"));

  const noBringIn = render(TransferScreen, {
    record,
    panel: "transfer",
    onPanel: () => {},
    onAction: () => {},
    allowed: (button) => button !== "callBringIn" && canUseButton(permissionsForRole([], "agent"), button),
  });
  assert.equal(buttonTexts(noBringIn).includes("Bring in"), false);
  assert.ok(buttonTexts(noBringIn).includes("Talk first"));
  assert.ok(buttonTexts(noBringIn).includes("Send straight"));

  const noOutside = render(TransferScreen, {
    record,
    panel: "transfer",
    onPanel: () => {},
    onAction: () => {},
    allowed: (button) => button !== "callTransferOutside" && canUseButton(permissionsForRole([], "agent"), button),
  });
  assert.equal(noOutside.includes("Call an outside number"), false);
  assert.ok(buttonTexts(noOutside).includes("Talk first"));

  const noTransfer = render(TransferScreen, {
    record,
    panel: "transfer",
    onPanel: () => {},
    onAction: () => {},
    allowed: () => false,
  });
  for (const label of ["Talk first", "Send straight", "Bring in"]) {
    assert.equal(buttonTexts(noTransfer).includes(label), false, `${label} hidden`);
  }

  const outside = render(TransferScreen, {
    record,
    panel: "outside",
    initialOutside: "+14155550142",
    onPanel: () => {},
    onAction: () => {},
    allowed: (button) => button !== "callTransferOutside" && canUseButton(permissionsForRole([], "agent"), button),
  });
  assert.ok(buttonTexts(outside).includes("Back to list"));
  assert.equal(buttonTexts(outside).includes("Talk first"), false);
  assert.equal(buttonTexts(outside).includes("Send straight"), false);
});

test("callback list, offer card and notice hide actions the role cannot use", () => {
  const view = {
    rows: [
      {
        id: "cb_1",
        name: "Jordan Alvarez",
        summary: "+1 (415) 555-0181, Callback requested",
        meta: "General Support, asked once",
        canCallBack: true,
        canClose: true,
        closeLabel: "Cancel",
        callback: { id: "cb_1", status: "pending" },
      },
    ],
    lines: [{ id: "q_intake", name: "General Support" }],
    closed: [],
    closedCount: 0,
  };
  const allowedList = render(CallbacksList, {
    view,
    agentId: "agt_maya",
    onEvent: () => {},
    allowed: allow("agent"),
  });
  for (const label of ["Add", "Call back", "Cancel"]) {
    assert.ok(buttonTexts(allowedList).includes(label), `agent callback list shows ${label}`);
  }
  const deniedList = render(CallbacksList, {
    view,
    agentId: "agt_maya",
    onEvent: () => {},
    allowed: allow("owner"),
  });
  assert.ok(deniedList.includes("Jordan Alvarez"));
  for (const label of ["Add", "Call back", "Cancel"]) {
    assert.equal(buttonTexts(deniedList).includes(label), false, `${label} hidden`);
  }

  const offer = {
    callbackId: "cb_1",
    agentId: "agt_maya",
    timeText: "0:12",
    hint: "Not dialed yet.",
    name: "Jordan Alvarez",
    phoneText: "+1 (415) 555-0181",
    lineName: "General Support",
    askedText: "once",
    waitingSinceText: "10:02",
    reason: "Callback requested",
  };
  const allowedOffer = render(CallbackOfferCard, {
    offer,
    onEvent: () => {},
    allowed: allow("agent"),
  });
  assert.ok(buttonTexts(allowedOffer).includes("Call"));
  assert.ok(buttonTexts(allowedOffer).includes("Decline"));
  const deniedOffer = render(CallbackOfferCard, {
    offer,
    onEvent: () => {},
    allowed: allow("owner"),
  });
  assert.equal(buttonTexts(deniedOffer).includes("Call"), false);
  assert.equal(buttonTexts(deniedOffer).includes("Decline"), false);
  assert.ok(deniedOffer.includes("Callback offer"));

  const notice = {
    callbackId: "cb_1",
    text: "This number is waiting for a call back.",
    actionLabel: "Close callback",
  };
  const allowedNotice = render(CallbackNotice, {
    notice,
    onEvent: () => {},
    allowed: allow("agent"),
  });
  assert.ok(buttonTexts(allowedNotice).includes("Close callback"));
  const deniedNotice = render(CallbackNotice, {
    notice,
    onEvent: () => {},
    allowed: allow("owner"),
  });
  assert.equal(buttonTexts(deniedNotice).includes("Close callback"), false);
  assert.ok(deniedNotice.includes("waiting for a call back"));
});

test("line limits render only for roles that can manage lines", () => {
  const state = makePreviewState();
  const agent = render(LineLimitsForm, {
    state,
    lineId: "q_triage",
    onEvent: () => {},
    allowed: allow("agent"),
  });
  assert.equal(agent, "");
  const supervisor = render(LineLimitsForm, {
    state,
    lineId: "q_triage",
    onEvent: () => {},
    allowed: allow("supervisor"),
  });
  assert.ok(supervisor.includes("Save line"));
  assert.ok(supervisor.includes("Tier 2 Triage"));
  const admin = render(LineLimitsForm, {
    state,
    lineId: "q_triage",
    onEvent: () => {},
    allowed: allow("admin"),
  });
  assert.ok(admin.includes("Save line"));
});

test("live call bar hides Transfer when the role cannot transfer", () => {
  const agent = {
    id: "agt_maya",
    kind: "agent",
    display_name: "Maya Chen",
    status: "Busy",
    endpoint_value: "",
    skills: [{ skill: "intake" }],
  };
  const call = {
    id: "call-1",
    state: "bridged",
    direction: "inbound",
    queue_id: "q_intake",
    skill: "intake",
    caller_label: "Fictional caller",
    caller_number: "+14155550181",
    created_at: "2026-12-23T12:00:00.000Z",
    queue_entered_at: "2026-12-23T12:00:00.000Z",
    connected_at: "2026-12-23T12:00:01.000Z",
    agent_id: "agt_maya",
  };
  const d = {
    stage: call,
    call,
    agent,
    s: {
      agents: [agent],
      calls: [call],
      contacts: [],
      callbacks: [],
      queues: [{ id: "q_intake", name: "General Support" }],
      legs: [],
      settings: {},
    },
    reason: "",
    post: async () => true,
    disabled: false,
    live: true,
    softphoneOn: true,
    phone: { muted: false, callId: "call-1" },
    error: "",
    allowed: allow("agent"),
  };
  const base = {
    d,
    page: "work",
    held: false,
    holdBusy: false,
    tool: "",
    kind: "live",
  };
  assert.ok(describeBar(base).buttons.some((b) => b.name === "transfer"));
  const denied = describeBar({
    ...base,
    d: { ...d, allowed: allow("owner") },
  });
  assert.equal(denied.buttons.some((b) => b.name === "transfer"), false);
  assert.ok(denied.buttons.some((b) => b.name === "hangup"));
});
