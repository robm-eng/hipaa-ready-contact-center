// A supervisor who joined the call finishes on the existing wrap-up screen
// with "Joined to help" already chosen. No separate outcome screen exists.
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

const TransferScreen = loadFile(
  path.join(root, "components/transfers/TransferScreen.jsx"),
).default;
const { buildRecord, wrapUpFor } = (() => {
  const record = require(path.join(root, "components/transfers/record.mjs"));
  const transfers = require(path.join(root, "lib/transfers.mjs"));
  return { buildRecord: record.buildRecord, wrapUpFor: transfers.wrapUpFor };
})();
const { OUTCOMES } = require(path.join(root, "components/workspace/model.mjs"));

const NOW = Date.parse("2026-12-25T15:00:00.000Z");
const iso = (ms) => new Date(ms).toISOString();

const STAFF = [
  { agentId: "agt_maya", name: "Maya Chen", role: "Agent" },
  { agentId: "agt_priya", name: "Priya Shah", role: "Supervisor" },
];
const LINES = [{ id: "q_intake", name: "General Support" }];

function joinedCall() {
  return {
    id: "call_jordan",
    state: "ended",
    direction: "inbound",
    agent_id: "agt_maya",
    queue_id: "q_intake",
    caller_label: "Jordan Alvarez",
    caller_number: "+14155550181",
    queue_entered_at: iso(NOW - 180000),
    connected_at: iso(NOW - 150000),
    created_at: iso(NOW - 180000),
    ended_at: iso(NOW - 1000),
    disposition: null,
    transfer: null,
    joining: null,
    parts: [
      {
        id: "p1",
        seq: 1,
        agent_id: "agt_maya",
        name: "Maya Chen",
        role: "owner",
        started_at: iso(NOW - 150000),
        ended_at: iso(NOW - 1000),
        end_reason: "call_ended",
        preset: null,
        outcome: null,
      },
      {
        id: "p2",
        seq: 2,
        agent_id: "agt_priya",
        name: "Priya Shah",
        role: "joined_out_loud",
        started_at: iso(NOW - 40000),
        ended_at: iso(NOW - 1000),
        end_reason: "call_ended",
        preset: "Joined to help",
        outcome: null,
      },
    ],
  };
}

test("the wrap-up for a joined supervisor is the existing screen with Joined to help chosen", () => {
  const call = joinedCall();
  const wrap = wrapUpFor(call, "agt_priya");
  assert.equal(wrap.preset, "Joined to help");

  const record = buildRecord({
    call,
    staff: STAFF,
    lines: LINES,
    presence: {},
    viewerId: "agt_priya",
    now: NOW,
  });
  assert.equal(record.screen, "wrap-up");
  assert.equal(record.wrap.preset, "Joined to help");
  assert.equal(record.wrap.selected, "Joined to help");
  assert.equal(record.wrap.options[0], "Joined to help");
  assert.deepEqual(
    record.wrap.options.slice(1),
    OUTCOMES.filter((outcome) => outcome !== "Joined to help"),
  );

  const html = renderToStaticMarkup(
    React.createElement(TransferScreen, {
      record,
      onAction: () => {},
    }),
  );
  const fieldset =
    html.match(/<fieldset class="outcomes">([\s\S]*?)<\/fieldset>/)?.[1] ?? "";
  const labels = [
    ...fieldset.matchAll(/<label class="pick">[\s\S]*?<span>([^<]+)<\/span><\/label>/g),
  ].map((match) => match[1]);
  assert.equal(labels[0], "Joined to help");
  const firstPick =
    fieldset.match(/<label class="pick">([\s\S]*?)<\/label>/)?.[1] ?? "";
  assert.match(firstPick, /checked=""/);
  assert.match(firstPick, /<span>Joined to help<\/span>/);
  assert.equal((fieldset.match(/checked=""/g) || []).length, 1);
  assert.match(html, /<button class="primary">Finish wrap-up<\/button>/);
});
