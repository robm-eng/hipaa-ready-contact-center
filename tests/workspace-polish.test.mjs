import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { existsSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { canUseButton, permissionsForRole } from "../lib/access.mjs";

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

const { Worklist } = loadFile(path.join(root, "components/workspace/Work.jsx"));

function worklist(role, live = false) {
  return renderToStaticMarkup(
    React.createElement(Worklist, {
      d: {
        s: {
          contacts: [
            {
              id: "con_1",
              label: "Jordan Alvarez",
              number: "+14155550181",
              queue_id: "q_1",
              reason: "Sample",
            },
          ],
          queues: [{ id: "q_1", name: "General Support" }],
          callbacks: [],
          calls: [],
        },
        waiting: [],
        live,
        disabled: false,
        now: Date.now(),
        post: () => {},
        allowed: (button) => canUseButton(permissionsForRole([], role), button),
      },
    }),
  );
}

test("Practice call is hidden when the role cannot use it or the site is live", () => {
  const agent = worklist("agent");
  assert.equal(agent.includes("Practice call"), false);
  assert.equal(agent.includes("Start practice call"), false);

  const supervisor = worklist("supervisor");
  assert.match(supervisor, /Practice call/);
  assert.match(supervisor, /Start practice call/);

  const liveSupervisor = worklist("supervisor", true);
  assert.equal(liveSupervisor.includes("Practice call"), false);
  assert.equal(liveSupervisor.includes("Start practice call"), false);
});

test("Setup keeps normal space between the people stack and Readiness", () => {
  const css = readFileSync("components/access/access.css", "utf8");
  assert.match(css, /\.cc \.access-people-stack \+ \.halves \{[^}]*margin-top: 32px;/);
});

test("Who answers which line check boxes use the accent blue", () => {
  const css = readFileSync("components/lines/lines.css", "utf8");
  assert.match(
    css,
    /\.cc \.line-staff-table input\[type="checkbox"\] \{[^}]*accent-color: var\(--accent\);/,
  );
});

test("Table cells keep words whole instead of breaking inside words", () => {
  // Table primitives moved from workspace.css into the shared ui.css.
  const css = readFileSync("components/workspace/ui.css", "utf8");
  assert.match(css, /\.cc :is\(th, td\) \{[^}]*overflow-wrap: normal;/);
});
