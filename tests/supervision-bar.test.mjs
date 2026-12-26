import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { existsSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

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
    jsc: { parser: { syntax: "ecmascript", jsx: true }, target: "es2022", transform: { react: { runtime: "automatic" } } },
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
      for (const candidate of [base, base + ".jsx", base + ".mjs", base + ".js", base + ".css"]) {
        if (existsSync(candidate) && statSync(candidate).isFile()) return loadFile(candidate);
      }
    }
    return require(id);
  };
  new Function("require", "module", "exports", code)(localRequire, module, module.exports);
  return module.exports;
}
const SupervisionBar = loadFile(path.join(root, "components/supervision/SupervisionBar.jsx")).default;
const T0 = Date.parse("2026-12-25T15:00:00.000Z");
const iso = (ms) => new Date(ms).toISOString();
function makeD({ mode = "listen", callPatch = {}, allowed = () => true, phone = {}, session = {} } = {}) {
  const call = {
    id: "call_jordan",
    state: "bridged",
    agent_id: "agt_maya",
    queue_id: "q_intake",
    caller_label: "Jordan Alvarez",
    connected_at: iso(T0 - 134000),
    supervision: [
      { id: "s1", supervisor_id: "agt_priya", name: "Priya Shah", mode, target_id: "agt_maya", state: "active", started_at: iso(T0 - 14000), socket: 2, ...session },
    ],
    ...callPatch,
  };
  const state = {
    supervisionEnabled: true,
    mode: "demo",
    viewer: { id: "priya", name: "Priya Shah", role: "admin", agentId: "agt_priya" },
    snapshot: {
      calls: [call],
      agents: [
        { id: "agt_maya", display_name: "Maya Chen" },
        { id: "agt_luis", display_name: "Luis Ortega" },
        { id: "agt_priya", display_name: "Priya Shah" },
      ],
      queues: [{ id: "q_intake", name: "General Support" }],
      lines: [],
    },
  };
  return {
    state,
    allowed,
    now: T0,
    phone: { callId: "call_jordan", listenOnly: true, muted: false, ...phone },
    refresh: async () => {},
  };
}
const render = (d) => renderToStaticMarkup(React.createElement(SupervisionBar, { d }));

test("listening bar has Listen pressed and no microphone, hold, hangup or transfer controls", () => {
  const html = render(makeD({ mode: "listen" }));
  for (const text of ["Listening", "Only you can hear this", "Maya Chen with Jordan Alvarez", "General Support", "Listen", "Coach", "Join", "Leave"]) {
    assert.ok(html.includes(text), `missing ${text}`);
  }
  assert.match(html, /<button type="button" aria-pressed="true"[^>]*>Listen<\/button>/);
  assert.equal(html.includes(">Mute<"), false);
  assert.equal(html.includes(">Unmute<"), false);
  for (const bad of ["whisper", "barge", "monitor", "Hold", "Hang up", "Transfer"]) {
    assert.equal(new RegExp(bad, "i").test(html), false, `found ${bad}`);
  }
});

test("coaching bar says only Maya hears you and offers Mute", () => {
  const html = render(makeD({ mode: "coach" }));
  assert.ok(html.includes("Coaching"));
  assert.ok(html.includes("Only Maya hears you"));
  assert.match(html, /<button type="button" aria-pressed="false"[^>]*>Mute<\/button>/);
  const muted = render(makeD({ mode: "coach", phone: { muted: true } }));
  assert.match(muted, /<button type="button" aria-pressed="true"[^>]*>Unmute<\/button>/);
});

test("joined bar says everyone hears you; hold shows caller on hold", () => {
  const joined = render(makeD({ mode: "join" }));
  assert.ok(joined.includes("On the call"));
  assert.ok(joined.includes("Everyone hears you"));
  assert.ok(joined.includes(">Mute<"));
  const held = render(makeD({ mode: "coach", callPatch: { state: "held" } }));
  assert.ok(held.includes("Caller is on hold"));
});

test("two staff in talk asks who to coach", () => {
  const html = render(
    makeD({
      mode: "listen",
      callPatch: {
        parts: [
          { id: "p1", agent_id: "agt_maya", ended_at: null },
          { id: "p2", agent_id: "agt_luis", ended_at: null },
        ],
      },
    }),
  );
  assert.ok(html.includes("Who to coach"));
  assert.match(html, /<select aria-label="Who to coach"/);
  assert.ok(html.includes("Maya Chen"));
  assert.ok(html.includes("Luis Ortega"));
});

test("bar follows rights and is hidden without a session", () => {
  const noJoin = render(makeD({ allowed: (b) => b !== "supervisorJoin" }));
  assert.equal(noJoin.includes(">Join<"), false);
  assert.ok(noJoin.includes(">Coach<"));
  const hidden = makeD();
  hidden.state.snapshot.calls[0].supervision = [];
  assert.equal(render(hidden), "");
  const off = makeD();
  off.state.supervisionEnabled = false;
  assert.equal(render(off), "");
});

test("connection lost notice shows even after the session is gone", () => {
  const d = makeD({ phone: { supervisionNotice: "Connection lost. Listen again." } });
  d.state.snapshot.calls[0].supervision = [];
  const html = render(d);
  assert.ok(html.includes("Connection lost. Listen again."));
  assert.match(html, /role="alert"/);
});

test("lost, ended and phone notices have a Close button", () => {
  const lost = makeD({ phone: { supervisionNotice: "Connection lost. Listen again.", supervisionLost: true } });
  lost.state.snapshot.calls[0].supervision = [];
  const lostHtml = render(lost);
  assert.ok(lostHtml.includes("Connection lost. Listen again."));
  assert.match(lostHtml, /<button type="button"[^>]*>Close<\/button>/);

  const ended = makeD({ phone: { supervisionNotice: "This call ended." } });
  ended.state.snapshot.calls[0].supervision = [];
  const endedHtml = render(ended);
  assert.ok(endedHtml.includes("This call ended."));
  assert.match(endedHtml, /<button type="button"[^>]*>Close<\/button>/);

  const active = render(
    makeD({ phone: { supervisionNotice: "Allow the microphone to coach." } }),
  );
  assert.ok(active.includes("Allow the microphone to coach."));
  assert.match(active, />Close<\/button>/);
});

test("microphone denied notice shows while listening", () => {
  const html = render(
    makeD({ mode: "listen", phone: { supervisionNotice: "Allow the microphone to coach." } }),
  );
  assert.ok(html.includes("Allow the microphone to coach."));
});

test("Workspace shows the supervision bar on every page", () => {
  const ws = readFileSync(path.join(root, "components/workspace/Workspace.jsx"), "utf8");
  assert.match(ws, /import SupervisionBar from "\.\.\/supervision\/SupervisionBar"/);
  assert.match(ws, /<SupervisionBar d=\{d\} \/>/);
});
