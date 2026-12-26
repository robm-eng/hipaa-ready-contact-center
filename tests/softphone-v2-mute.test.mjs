import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const swc = require("next/dist/build/swc");
const React = require("react");
const { renderToStaticMarkup } = require("react-dom/server");
const jsxRuntime = require("react/jsx-runtime");

function compile(relPath) {
  const file = path.join(root, relPath);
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

function evaluate(relPath, deps = {}) {
  const code = compile(relPath);
  const module = { exports: {} };
  const localRequire = (id) => {
    if (Object.prototype.hasOwnProperty.call(deps, id)) return deps[id];
    if (id === "react") return React;
    if (id === "react/jsx-runtime") return jsxRuntime;
    if (id.startsWith(".")) {
      const target = path.resolve(path.dirname(path.join(root, relPath)), id);
      if (target.endsWith(".mjs")) return require(target);
    }
    throw new Error("unexpected import " + id + " from " + relPath);
  };
  new Function("require", "module", "exports", code)(
    localRequire,
    module,
    module.exports,
  );
  return module.exports;
}

const model = require(path.join(root, "components/workspace/model.mjs"));
const Kit = evaluate("components/workspace/Kit.jsx", {
  react: React,
  "./model.mjs": model,
});
const CallBar = evaluate("components/workspace/CallBar.jsx", {
  react: React,
  "./Kit": Kit,
  "./model.mjs": model,
  "./Recording": { RecordingStatus: () => null },
  "../../lib/phone.mjs": require(path.join(root, "lib/phone.mjs")),
});

function buttonNames(markup) {
  return [...markup.matchAll(/<button\b[^>]*>([\s\S]*?)<\/button>/g)].map((m) =>
    m[1].replace(/<[^>]+>/g, "").replace(/\s+/g, " ").trim(),
  );
}
function text(markup) {
  return markup
    .replace(/<style[\s\S]*?<\/style>/g, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&#x27;|&apos;/g, "'")
    .replace(/\s+/g, " ")
    .trim();
}

function mockPhone(overrides = {}) {
  return {
    status: "connected",
    ready: true,
    mic: "granted",
    callId: "call-1",
    muted: false,
    devices: { microphones: [], speakers: [] },
    stats: { rttMs: null, bufferMs: 0, lost: 0 },
    setMuted: () => {},
    ...overrides,
  };
}

function softCall(overrides = {}) {
  return {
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
    staff_audio: "browser",
    ...overrides,
  };
}

function renderBar({ softphoneOn = true, phone = mockPhone(), call = softCall(), stage = call, wrap = undefined } = {}) {
  const agent = {
    id: "agt_maya",
    kind: "agent",
    display_name: "Maya Chen",
    status: "Busy",
    endpoint_value: "",
    skills: [{ skill: "intake" }],
  };
  const s = {
    agents: [agent],
    calls: call ? [call] : [],
    contacts: [],
    callbacks: [],
    queues: [{ id: "q_intake", name: "General Support" }],
    legs: [],
    settings: {},
  };
  const d = {
    stage,
    call,
    wrap,
    agent,
    s,
    reason: call ? "Call in progress" : "",
    post: async () => true,
    disabled: false,
    live: true,
    phone,
    softphoneOn,
  };
  return renderToStaticMarkup(React.createElement(CallBar.default, { d, page: "work" }));
}

// Round 6: every connected live call now uses the shared transfer screen, so
// Transfer is offered on a connected browser call too (previously hidden).
test("softphone v2 mute: connected call shows Mute, Hold, Keypad and Transfer, and Unmute while muted", () => {
  const idle = renderBar({ phone: mockPhone({ muted: false }) });
  const names = buttonNames(idle);
  assert.ok(names.includes("Mute"), "Mute is offered during a connected softphone call");
  for (const shown of ["Hold", "Keypad", "Transfer"]) {
    assert.ok(names.includes(shown), `${shown} is offered during a connected softphone call`);
  }
  for (const hidden of ["Unmute", "Resume"]) {
    assert.equal(names.includes(hidden), false, `${hidden} stays hidden for a connected browser call`);
  }
  assert.match(text(idle), /Connected/);
  assert.doesNotMatch(text(idle), /Connected, muted/);
  assert.match(idle, /aria-pressed="false"/);

  const muted = renderBar({ phone: mockPhone({ muted: true }) });
  const namesMuted = buttonNames(muted);
  assert.ok(namesMuted.includes("Unmute"), "Muted call offers Unmute");
  assert.equal(namesMuted.includes("Mute"), false);
  assert.match(text(muted), /Connected, muted/);
  assert.match(muted, /aria-pressed="true"/);
});

test("softphone v2 mute: ringing offer has no Mute, and the old phone path keeps its controls", () => {
  const ringing = softCall({ state: "agent_ringing", connected_at: null, agent_id: "agt_maya" });
  const offer = renderBar({
    call: undefined,
    stage: ringing,
    phone: mockPhone({ status: "ready", callId: null, muted: false }),
  });
  const offerNames = buttonNames(offer);
  for (const name of ["Mute", "Unmute", "Hold", "Keypad"]) {
    assert.equal(offerNames.includes(name), false, `ringing offer must not show ${name}`);
  }

  const legacy = renderBar({ softphoneOn: false, phone: undefined });
  const legacyNames = buttonNames(legacy);
  for (const name of ["Mute", "Hold", "Keypad", "Transfer"]) {
    assert.ok(legacyNames.includes(name), `old phone path still shows ${name}`);
  }
});

test("settings privacy page shows the real recording state in plain words and drops the old technical panels", () => {
  const Settings = evaluate("components/workspace/Settings.jsx", {
    react: React,
    "./useDesk": { request: async () => ({}) },
    "./Kit": Kit,
    "./model.mjs": model,
    "../../lib/staff-phone.mjs": require(path.join(root, "lib/staff-phone.mjs")),
    "../../lib/phone.mjs": require(path.join(root, "lib/phone.mjs")),

    "../access/PeoplePanel": () => null,
    "../access/RolesPanel": () => null,
    "../access/ActivityLog": () => null,
    "../lines/LineLimitsForm": { default: () => null },
    "../menu/PhoneMenu": { default: () => null },
    "./Recording": { RecordingSettings: () => null },
    "../lines/LineStaffForm": { default: () => null },
});
  const base = {
    s: { settings: {} },
    state: { signatureEnforced: true },
    agent: { id: "agt_maya", display_name: "Maya", endpoint_value: "" },
    post: async () => true,
    live: true,
    disabled: false,
    call: null,
    wrap: null,
  };
  const on = renderToStaticMarkup(
    React.createElement(Settings.default, {
      d: { ...base, softphoneOn: true },
      privacy: true,
      privacyInfo: {
        recordingSummary: {
          known: true,
          recordCalls: true,
          transcriptsEnabled: true,
          retentionDays: 30,
          noticeEnabled: true,
          canRecord: true,
        },
      },
    }),
  );
  assert.match(text(on), /Calls are recorded and written out\./);
  assert.match(text(on), /Notes are saved while you type\./);
  assert.match(text(on), /Leave sensitive details out of notes\./);
  assert.match(text(on), /Use made-up data only\./);
  for (const removed of ["Voice API Call Control", "Browser call audio", "Staff phone credentials", "Audio path", "Telnyx", "SIP"]) {
    assert.equal(text(on).includes(removed), false, removed);
  }

  const off = renderToStaticMarkup(
    React.createElement(Settings.default, {
      d: { ...base, softphoneOn: false },
      privacy: true,
      privacyInfo: {
        recordingSummary: {
          known: true,
          recordCalls: false,
          transcriptsEnabled: false,
          retentionDays: 30,
          noticeEnabled: false,
          canRecord: true,
        },
      },
    }),
  );
  assert.match(text(off), /Calls are not recorded or written out\./);
});
