// Quiet staff call-bar line when a supervisor is listening, coaching or on
// the call. Made-up people only; no sound and no controls.
import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { existsSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { staffHint } from "../lib/supervision.mjs";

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

const StaffNote =
  loadFile(path.join(root, "components/supervision/StaffNote.jsx")).default;

function makeD(entries, overrides = {}) {
  return {
    state: {
      supervisionEnabled: true,
      viewer: { id: "maya", role: "agent", agentId: "agt_maya" },
      snapshot: { calls: [] },
      ...overrides.state,
    },
    call: {
      id: "call_jordan",
      state: "bridged",
      agent_id: "agt_maya",
      supervision: entries,
    },
    agent: { id: "agt_maya", display_name: "Maya Chen" },
    ...overrides.d,
  };
}

const html = (d) => renderToStaticMarkup(React.createElement(StaffNote, { d }));

test("staffHint gives one quiet line for listening, coaching and joined", () => {
  assert.equal(
    staffHint({ supervision: [{ name: "Priya Shah", mode: "listen", state: "active" }] }, "agt_maya"),
    "Priya is listening",
  );
  assert.equal(
    staffHint({ supervision: [{ name: "Priya Shah", mode: "coach", state: "active", target_id: "agt_maya" }] }, "agt_maya"),
    "Priya is coaching you",
  );
  assert.equal(
    staffHint({ supervision: [{ name: "Priya Shah", mode: "join", state: "active", target_id: "agt_maya" }] }, "agt_maya"),
    "Priya joined",
  );
});

test("staffHint names two listeners in full and ignores inactive or own entries", () => {
  assert.equal(
    staffHint(
      {
        supervision: [
          { name: "Priya Shah", mode: "listen", state: "active" },
          { name: "Owen Blake", mode: "listen", state: "active" },
        ],
      },
      "agt_maya",
    ),
    "Priya Shah and Owen Blake are listening",
  );
  assert.equal(
    staffHint(
      {
        supervision: [
          { id: "s1", supervisor_id: "agt_priya", name: "Priya Shah", mode: "listen", state: "starting" },
          { id: "s2", supervisor_id: "agt_owen", name: "Owen Blake", mode: "listen", state: "active" },
        ],
      },
      "agt_maya",
    ),
    "Owen is listening",
  );
  assert.equal(
    staffHint(
      {
        supervision: [
          { id: "s1", supervisor_id: "agt_priya", name: "Priya Shah", mode: "join", state: "active" },
        ],
      },
      "agt_priya",
    ),
    "",
    "a supervisor does not see a staff line about their own session",
  );
  assert.equal(staffHint({}, "agt_maya"), "");
  assert.equal(staffHint({ supervision: [] }, "agt_maya"), "");
});

test("StaffNote renders the exact quiet line with no controls or tones", () => {
  const listening = html(
    makeD([{ name: "Priya Shah", mode: "listen" }]),
  );
  assert.match(listening, /<span class="supervision-staff-note" role="status">Priya is listening<\/span>/);
  assert.doesNotMatch(listening, /<button|<audio|aria-pressed/);

  const coaching = html(makeD([{ name: "Priya Shah", mode: "coach" }]));
  assert.match(coaching, />Priya is coaching you</);

  const joined = html(makeD([{ name: "Priya Shah", mode: "join" }]));
  assert.match(joined, />Priya joined</);

  const two = html(
    makeD([
      { name: "Priya Shah", mode: "listen" },
      { name: "Owen Blake", mode: "listen" },
    ]),
  );
  assert.match(two, />Priya Shah and Owen Blake are listening</);

  for (const words of [/whisper/i, /barge/i, /monitor/i]) {
    assert.doesNotMatch(listening + coaching + joined + two, words);
  }
});

test("two supervisors in different modes are both named", () => {
  const mixed = html(
    makeD([
      { name: "Priya Shah", mode: "listen" },
      { name: "Owen Blake", mode: "coach" },
    ]),
  );
  assert.match(mixed, />Priya is listening, Owen is coaching you</);
});

test("StaffNote stays hidden when supervision is off, there is no call, or nobody is active", () => {
  assert.equal(html(makeD([{ name: "Priya Shah", mode: "listen" }], { state: { supervisionEnabled: false } })), "");
  assert.equal(html({ state: { supervisionEnabled: true }, call: null, agent: { id: "agt_maya" } }), "");
  assert.equal(html(makeD([])), "");
  assert.equal(
    html(makeD([{ name: "Priya Shah", mode: "listen", state: "starting" }])),
    "",
    "a starting supervisor is not announced yet",
  );
});

test("the workspace passes the staff line into the call bar row", () => {
  const workspace = readFileSync(
    path.join(root, "components/workspace/Workspace.jsx"),
    "utf8",
  );
  assert.match(workspace, /import StaffNote from "\.\.\/supervision\/StaffNote";/);
  assert.match(workspace, /<CallBar[^>]*staffNote=\{<StaffNote d=\{d\} \/>\}/);
  const callBar = readFileSync(
    path.join(root, "components/workspace/CallBar.jsx"),
    "utf8",
  );
  assert.match(callBar, /\{props\.staffNote \|\| null\}/);
});
