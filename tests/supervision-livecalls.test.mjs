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
      for (const candidate of [base, base + ".jsx", base + ".mjs", base + ".js", base + ".css"]) {
        if (existsSync(candidate) && statSync(candidate).isFile()) return loadFile(candidate);
      }
    }
    return require(id);
  };
  new Function("require", "module", "exports", code)(localRequire, module, module.exports);
  return module.exports;
}

const LiveCalls = loadFile(path.join(root, "components/supervision/LiveCalls.jsx")).default;

const T0 = Date.parse("2026-12-25T15:00:00.000Z");
const iso = (ms) => new Date(ms).toISOString();

function state(overrides = {}) {
  return {
    supervisionEnabled: true,
    mode: "demo",
    viewer: { id: "priya", name: "Priya Shah", role: "admin", agentId: "agt_priya" },
    snapshot: {
      calls: [
        {
          id: "call_jordan",
          state: "bridged",
          agent_id: "agt_maya",
          queue_id: "q_intake",
          caller_label: "Jordan Alvarez",
          connected_at: iso(T0 - 134000),
        },
        {
          id: "call_riley",
          state: "held",
          agent_id: "agt_luis",
          queue_id: "q_ref",
          caller_label: "Riley Nguyen",
          connected_at: iso(T0 - 67000),
          supervision: [
            {
              id: "s1",
              supervisor_id: "agt_priya",
              name: "Priya Shah",
              mode: "listen",
              target_id: "agt_luis",
              state: "active",
              started_at: iso(T0 - 5000),
              socket: 2,
            },
          ],
        },
      ],
      agents: [
        { id: "agt_maya", display_name: "Maya Chen" },
        { id: "agt_luis", display_name: "Luis Ortega" },
        { id: "agt_priya", display_name: "Priya Shah" },
      ],
      queues: [
        { id: "q_intake", name: "General Support" },
        { id: "q_ref", name: "Billing" },
      ],
      lines: [],
    },
    allowed: () => true,
    now: T0,
    phone: {},
    refresh: async () => {},
    ...overrides,
  };
}

test("LiveCalls renders the approved table with caller, line, staff, time and Listen", () => {
  const html = renderToStaticMarkup(React.createElement(LiveCalls, { d: state() }));
  assert.match(html, /<section[^>]*aria-labelledby="supervision-live-title"/);
  assert.match(html, /<h2 id="supervision-live-title">Live calls<\/h2>/);
  assert.match(html, /2 calls/);
  for (const text of ["Caller", "Line", "Staff", "Time", "Jordan Alvarez", "General Support", "Maya Chen", "02:14", "Riley Nguyen", "Billing", "Luis Ortega", "01:07", "Listen"]) {
    assert.ok(html.includes(text), `missing ${text}`);
  }
  assert.match(html, /<table/);
  assert.match(html, /<thead>/);
  assert.match(html, /scope="col"/);
  assert.match(html, /type="button"/);
  assert.match(html, /<th scope="col"><span class="sr-only">Action<\/span><\/th>/);
  assert.match(html, /data-label="Caller"/);
  assert.match(html, /data-label="Line"/);
  assert.match(html, /data-label="Staff"/);
  assert.match(html, /data-label="Time"/);
  // My session row is disabled and names the current mode.
  assert.match(html, /<button type="button" disabled="" aria-pressed="true">Listening<\/button>/);
  assert.equal(/whisper|barge|monitor/i.test(html), false);
});

test("LiveCalls shows why Listen is not offered instead of a dead button", () => {
  const d = state();
  d.snapshot.calls.push({
    id: "call_sam",
    state: "bridged",
    agent_id: "agt_maya",
    queue_id: "q_intake",
    caller_label: "Sam Lee",
    connected_at: iso(T0 - 10000),
  });
  const html = renderToStaticMarkup(React.createElement(LiveCalls, { d }));
  assert.match(html, /You are already listening on another call\./);
  assert.match(html, /aria-describedby="sup-why-call_sam"/);
  assert.match(html, /<button type="button" disabled="" aria-describedby="sup-why-call_sam">Listen<\/button>/);
});

test("LiveCalls is hidden when supervision is off or call:listen is missing", () => {
  assert.equal(
    renderToStaticMarkup(React.createElement(LiveCalls, { d: state({ supervisionEnabled: false }) })),
    "",
  );
  assert.equal(
    renderToStaticMarkup(
      React.createElement(LiveCalls, {
        d: state({ allowed: (b) => b !== "supervisorListen" }),
      }),
    ),
    "",
  );
});

test("LiveCalls shows an empty state when nobody is on a live call", () => {
  const d = state();
  d.snapshot.calls = [];
  const html = renderToStaticMarkup(React.createElement(LiveCalls, { d }));
  assert.match(html, /No live calls right now\./);
  assert.equal(html.includes("<table"), false);
});

test("supervision CSS stacks live calls at 375 px without sideways scrolling", () => {
  const css = readFileSync(path.join(root, "components/supervision/supervision.css"), "utf8");
  assert.match(css, /@media \(max-width: 640px\)/);
  assert.match(css, /content: attr\(data-label\)/);
  assert.match(css, /\.cc \.supervision-table[\s\S]*display: block/);
  assert.equal(/#[0-9a-fA-F]{3,8}\b/.test(css), false, "no new colors");
  assert.equal(/font-family/.test(css), false, "no new fonts");
  assert.equal(/border-radius/.test(css), false, "no new radii");
});

test("Live calls action column aligns its button with the table right edge", () => {
  const css = readFileSync(path.join(root, "components/supervision/supervision.css"), "utf8");
  const action = css.match(/\.cc \.supervision-table td\.sup-action \{[^}]*\}/);
  assert.ok(action, "sup-action rule exists");
  assert.match(action[0], /text-align:\s*right;/);
  assert.match(
    css,
    /@media \(max-width: 640px\)[\s\S]*\.cc \.supervision-table td\.sup-action \{[^}]*text-align:\s*left;/,
  );
});

test("old supervision code is removed from Operations and replaced by SupervisorPage", () => {
  const ops = readFileSync(path.join(root, "components/workspace/Operations.jsx"), "utf8");
  assert.equal(ops.includes("api/supervisor/actions"), false);
  assert.equal(ops.includes("function Supervision"), false);
  assert.equal(/whisper|barge|monitor/i.test(ops), false);
  assert.match(ops, /<SupervisorPage d=\{d\} \/>/);
  assert.match(ops, /supervision\/SupervisorPage/);
});
