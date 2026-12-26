import test from "node:test";
import assert from "node:assert/strict";
import { readFile, readdir } from "node:fs/promises";
import { existsSync, readFileSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { loginPage } from "../lib/operator-gate-html.mjs";

const require = createRequire(import.meta.url);
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const swc = require("next/dist/build/swc");
const React = require("react");
const { renderToStaticMarkup } = require("react-dom/server");
const jsxRuntime = require("react/jsx-runtime");

function compile(file) {
  const text = readFileSync(file, "utf8");
  return swc.transformSync(text, {
    filename: file,
    jsc: {
      parser: { syntax: "ecmascript", jsx: true },
      target: "es2022",
      transform: { react: { runtime: "automatic" } },
    },
    module: { type: "commonjs" },
  }).code;
}

function makeLoader() {
  const cache = new Map();
  function load(file) {
    if (cache.has(file)) return cache.get(file).exports;
    if (file.endsWith(".css")) return {};
    const module = { exports: {} };
    cache.set(file, module);
    const localRequire = (id) => {
      if (id === "react") return React;
      if (id === "react/jsx-runtime") return jsxRuntime;
      if (id.startsWith(".")) {
        const base = path.resolve(path.dirname(file), id);
        for (const candidate of [base, base + ".jsx", base + ".mjs", base + ".js", base + ".css"]) {
          if (existsSync(candidate) && statSync(candidate).isFile()) return load(candidate);
        }
      }
      return require(id);
    };
    new Function("require", "module", "exports", compile(file))(localRequire, module, module.exports);
    return module.exports;
  }
  return load;
}

test("Shared-password sign-in page wears the navy frame and says Password", () => {
  const page = loginPage();
  assert.match(page, /<div class="frame"><div class="rail"><strong>Contact Center<\/strong><\/div>/);
  assert.match(page, /<h1>Sign in<\/h1>/);
  assert.match(page, /<p>Enter the password to open the contact center\.<\/p>/);
  assert.match(page, /<label for="password"><span>Password<\/span>/);
  assert.match(page, /<input id="password" name="password" type="password"/);
  assert.match(page, /<form class="rows" method="POST" action="\/__login"/);
  assert.match(page, /<button type="submit">Sign in<\/button>/);
  assert.equal(/operator/i.test(page), false, "the shared-password page never says operator");
  assert.match(page, /--navy:light-dark\(#101c36,#1c2e58\)/);
  assert.match(page, /%23101c36/, "favicon uses the navy fill");
  const failed = loginPage("Wrong password.");
  assert.match(failed, /<div class="error" role="alert">Wrong password\.<\/div>/);
});

test("Shared-password sign-in page uses system fonts, light-dark tokens and phone targets", () => {
  const page = loginPage();
  assert.equal(
    /fonts\.googleapis|fonts\.gstatic|@font-face|@import|<link[^>]+stylesheet/i.test(page),
    false,
    "no outside fonts or style sheets",
  );
  assert.match(page, /--font-ui:system-ui/);
  assert.match(page, /color-scheme:light dark/);
  assert.match(page, /light-dark\(/);
  assert.match(page, /@media\(max-width:560px\)\{[\s\S]*button,input\{min-height:44px\}\}/);
});

test("Sign-in forms sit at a calm height, collapsing to the top when space runs out", async () => {
  const gate = loginPage();
  assert.match(gate, /\.form\{[^}]*margin-block:auto\}/);
  const css = await readFile("components/workspace/workspace.css", "utf8");
  const form = css.match(/\.cc \.splash-form \{[^}]*\}/)?.[0] ?? "";
  assert.match(form, /margin-block: auto;/);
  const body = css.match(/\.cc \.splash-body \{[^}]*\}/)?.[0] ?? "";
  assert.match(body, /display: flex;/);
  assert.match(body, /flex-direction: column;/);
});

test("Sign-in screens use the navy rail frame and field rows, never a main element", () => {
  const load = makeLoader();
  const { default: Splash } = load(path.join(root, "components/access/Splash.jsx"));
  const markup = renderToStaticMarkup(
    React.createElement(Splash, { title: "Sign in" }, React.createElement("p", null, "Body")),
  );
  assert.match(markup, /class="cc splash access-splash"/);
  assert.match(markup, /class="splash-rail"><strong>Contact Center<\/strong><\/div>/);
  assert.match(markup, /class="splash-body"><div class="splash-form"><h1>Sign in<\/h1>/);
  assert.equal(markup.includes("<main"), false);

  const { default: SignInScreen } = load(path.join(root, "components/access/SignInScreen.jsx"));
  const signIn = renderToStaticMarkup(React.createElement(SignInScreen, {}));
  assert.match(signIn, /class="field-rows access-form"/);
  assert.match(signIn, /<span>Username<\/span>/);
  assert.match(signIn, /<span>Password<\/span>/);
  assert.match(signIn, /<div class="line"><button class="primary" type="submit">Sign in<\/button><\/div>/);
});

test("First admin, choose password and lock screens use field rows", async () => {
  for (const file of [
    "components/access/FirstAdminScreen.jsx",
    "components/access/ChangePasswordScreen.jsx",
    "components/access/LockedScreen.jsx",
    "components/access/SignInScreen.jsx",
  ]) {
    const source = await readFile(file, "utf8");
    assert.match(source, /className="field-rows access-form"/, file);
    assert.match(source, /<Splash title=/, file);
    assert.equal(source.includes('className="stackform"'), false, file);
  }
  const first = await readFile("components/access/FirstAdminScreen.jsx", "utf8");
  assert.match(first, /<fieldset className="access-lines">\s*<legend>Lines<\/legend>\s*<div className="access-lines-choices">/);
});

test("People, Roles and Activity forms use field rows and keep their test hooks", async () => {
  const people = await readFile("components/access/PeoplePanel.jsx", "utf8");
  assert.match(people, /className="access-add-form field-rows"/);
  assert.equal((people.match(/field-rows access-inline-form/g) || []).length, 3);
  assert.match(people, /<div className="access-lines-choices">/);
  assert.match(people, /id="access-add-form"/);

  const roles = await readFile("components/access/RolesPanel.jsx", "utf8");
  assert.match(roles, /className="access-add-form access-role-form field-rows"/);
  assert.match(roles, /<fieldset className="access-role-group" key=\{group\.name\}>/);
  assert.match(roles, /<legend>\{group\.name\}<\/legend>/);
  assert.match(roles, /className="access-role-notice"/);

  const activity = await readFile("components/access/ActivityLog.jsx", "utf8");
  assert.match(activity, /className="field-rows access-activity-filters"/);
  assert.match(activity, /<span>What happened<\/span>/);

  const own = await readFile("components/access/OwnPassword.jsx", "utf8");
  assert.match(own, /className="field-rows access-dialog-form"/);
});

test("People row actions sit in one Edit column and open rows keep their place", async () => {
  const people = await readFile("components/access/PeoplePanel.jsx", "utf8");
  assert.match(people, /<th scope="col">Edit<\/th>/);
  assert.equal(people.includes('data-label="Actions"'), false);
  const editCell = people.match(/<td data-label="Edit"[\s\S]*?<\/td>/)?.[0] ?? "";
  for (const label of [
    "Change role",
    "Edit lines",
    "Change name",
    "Reset",
    "Remove",
    "Restore",
  ]) {
    assert.ok(editCell.includes(label), `Edit cell holds ${label}`);
  }
  const css = await readFile("components/access/access.css", "utf8");
  assert.equal(
    /\.access-people-table tr\[data-on\] td\s*\{[^}]*vertical-align/.test(css),
    false,
    "an open row keeps its cells vertically centered",
  );
  assert.equal(
    /\.access-roles-table tr\[data-on\] > td:not\(\[colspan\]\)/.test(css),
    false,
    "an open role row keeps its cell padding",
  );
  assert.match(css, /\.cc \.access-row-actions \{[^}]*flex-wrap: wrap;/);
  assert.match(
    css,
    /\.cc \.access-people-table \.access-row-actions button\.text \+ button\.text \{[^}]*margin-left: 0;/,
    "row action gaps replace the old inline button spacing",
  );
  assert.match(
    css,
    /@container sheet \(min-width: 880px\) \{[\s\S]*?\.access-people-table tr > :is\(th, td\):last-child \{[^}]*width: 344px;/,
    "wide sheets give the Edit column room for one line of actions",
  );
});

test("Role and line form hairlines sit above group names, not through them", async () => {
  const access = await readFile("components/access/access.css", "utf8");
  const lines = await readFile("components/lines/lines.css", "utf8");
  const blocks = [
    [
      ".cc .access-role-group",
      access.match(/\.cc \.access-role-group \{[^}]*\}/)?.[0] ?? "",
      access,
      ".cc .access-role-group::before",
    ],
    [
      ".cc .field-rows > .access-lines",
      access.match(/\.cc \.field-rows > \.access-lines \{[^}]*\}/)?.[0] ?? "",
      access,
      ".cc .field-rows > .access-lines::before",
    ],
    [
      ".cc .lines-limits fieldset",
      lines.match(/\.cc \.lines-limits fieldset \{[^}]*\}/)?.[0] ?? "",
      lines,
      ".cc .lines-limits fieldset::before",
    ],
  ];
  for (const [name, block, css, pseudo] of blocks) {
    assert.match(block, /position: relative;/, name);
    assert.equal(/border-top\s*:/.test(block), false, `${name} has no border-top`);
    assert.ok(css.includes(pseudo + " {"), `${name} draws a top hairline`);
    const rule = css.slice(css.indexOf(pseudo + " {")).split("}")[0];
    assert.match(rule, /height: 1px;/);
    assert.match(rule, /background: var\(--hairline\);/);
  }
});

test("Activity log filters sit in one row above the table from 701px sheets", async () => {
  const css = await readFile("components/access/access.css", "utf8");
  assert.match(css, /@container sheet \(min-width: 701px\) \{\s*\.cc \.field-rows\.access-activity-filters \{[^}]*display: grid;[^}]*grid-template-columns: repeat\(3, minmax\(0, 1fr\)\);/);
  assert.match(css, /\.cc \.field-rows\.access-activity-filters > label \{[^}]*border-top: 0;/);
});

test("Change password dialog is the only shadowed panel and uses 6px corners", async () => {
  const css = await readFile("components/access/access.css", "utf8");
  const dialog = css.match(/\.cc \.access-dialog \{[^}]*\}/)?.[0] ?? "";
  assert.match(dialog, /border-radius: var\(--radius-md\);/);
  assert.match(dialog, /box-shadow: var\(--pop\);/);
  assert.equal((css.match(/box-shadow:\s*var\(--pop\)/g) || []).length, 1);
  assert.match(css, /\.cc \.field-rows > \.access-lines \{[^}]*grid-template-columns: 220px minmax\(0, 1fr\);/);
});

test("Access screens and styles load no outside fonts or style sheets", async () => {
  const dir = path.join(root, "components/access");
  const files = (await readdir(dir)).map((name) => path.join(dir, name));
  files.push(path.join(root, "lib/operator-gate-html.mjs"));
  for (const file of files) {
    const text = await readFile(file, "utf8");
    assert.equal(
      /fonts\.googleapis|fonts\.gstatic|@font-face|@import/i.test(text),
      false,
      `${path.basename(file)} loads no outside fonts`,
    );
  }
});
