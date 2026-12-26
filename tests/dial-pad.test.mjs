import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { existsSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const swc = require("next/dist/build/swc");

function compile(file) {
  return swc.transformSync(readFileSync(file, "utf8"), {
    filename: file,
    jsc: {
      parser: { syntax: "ecmascript", jsx: true },
      target: "es2022",
      transform: { react: { runtime: "automatic" } },
    },
    module: { type: "commonjs" },
  }).code;
}

function sameDeps(previous, next) {
  if (previous === undefined || next === undefined) return false;
  if (previous.length !== next.length) return false;
  return previous.every((value, index) => Object.is(value, next[index]));
}

function createRuntime() {
  const instances = new Map();
  let current = null;
  let dirty = false;
  let effects = [];

  const React = {
    useState(initial) {
      const inst = current;
      const index = inst.cursor++;
      if (!(index in inst.slots)) {
        inst.slots[index] =
          typeof initial === "function" ? initial() : initial;
      }
      const setValue = (next) => {
        const value =
          typeof next === "function" ? next(inst.slots[index]) : next;
        if (Object.is(value, inst.slots[index])) return;
        inst.slots[index] = value;
        dirty = true;
      };
      return [inst.slots[index], setValue];
    },
    useRef(initial) {
      const inst = current;
      const index = inst.cursor++;
      if (!(index in inst.slots)) inst.slots[index] = { current: initial };
      return inst.slots[index];
    },
    useCallback(fn, deps) {
      const inst = current;
      const index = inst.cursor++;
      const previous = inst.slots[index];
      if (!previous || !sameDeps(previous.deps, deps)) {
        inst.slots[index] = { fn, deps: deps ? [...deps] : deps };
      }
      return inst.slots[index].fn;
    },
    useEffect(fn, deps) {
      const inst = current;
      const index = inst.cursor++;
      const previous = inst.slots[index];
      if (previous && sameDeps(previous.deps, deps)) return;
      const slot = {
        deps: deps ? [...deps] : deps,
        cleanup: previous?.cleanup,
      };
      inst.slots[index] = slot;
      effects.push({ slot, fn });
    },
  };

  function instance(pathKey, type) {
    let inst = instances.get(pathKey);
    if (!inst || inst.type !== type) {
      if (inst && typeof inst.cleanup === "function") inst.cleanup();
      inst = { type, slots: [], cursor: 0 };
      instances.set(pathKey, inst);
    }
    return inst;
  }

  function expand(node, pathKey) {
    if (node == null || typeof node !== "object") return node;
    if (Array.isArray(node)) {
      return node.map((child, index) =>
        expand(child, pathKey + "." + (child?.key ?? index)),
      );
    }
    if (typeof node.type === "function") {
      const inst = instance(pathKey, node.type);
      const previous = current;
      current = inst;
      inst.cursor = 0;
      let output;
      try {
        output = node.type(node.props ?? {});
      } finally {
        current = previous;
      }
      return expand(output, pathKey + ".out");
    }
    if (typeof node.type === "symbol") {
      return expand(node.props?.children ?? null, pathKey + ".frag");
    }
    const props = node.props ?? {};
    return {
      ...node,
      props: {
        ...props,
        children: expand(props.children, pathKey + ".children"),
      },
    };
  }

  function render(element) {
    let tree;
    for (let pass = 0; pass < 50; pass++) {
      dirty = false;
      effects = [];
      tree = expand(element, "root");
      const pending = effects.splice(0);
      for (const { slot, fn } of pending) {
        if (typeof slot.cleanup === "function") slot.cleanup();
        slot.cleanup = fn();
      }
      if (!dirty) return tree;
    }
    throw new Error("render did not settle");
  }

  function unmount() {
    for (const inst of instances.values()) {
      for (const slot of inst.slots) {
        if (slot && typeof slot === "object" && typeof slot.cleanup === "function") {
          slot.cleanup();
          slot.cleanup = null;
        }
      }
    }
    instances.clear();
  }

  return { React, render, unmount };
}

function makeLoader(runtime) {
  const jsx = (type, props, key) => ({ type, props: props || {}, key });
  const jsxRuntime = {
    Fragment: Symbol("Fragment"),
    jsx,
    jsxs: jsx,
    jsxDEV: jsx,
  };
  const Box = ({ title, children }) =>
    jsx("section", {
      className: "section",
      children: [jsx("h2", { children: title }), children],
    });
  const stubs = new Map([
    [
      path.join(root, "components/workspace/Kit.jsx"),
      {
        Icon: () => null,
        Timer: () => null,
        Box,
        State: ({ children }) => jsx("span", { children }),
        Badge: ({ children }) => jsx("span", { children }),
      },
    ],
    [
      // Measures the band in a browser; there is nothing to measure here.
      path.join(root, "components/workspace/band-fit.mjs"),
      { useBandFit() {} },
    ],
    [
      path.join(root, "components/workspace/Strands.jsx"),
      { default: () => null },
    ],
  ]);
  const cache = new Map();
  function load(file) {
    if (stubs.has(file)) return stubs.get(file);
    if (cache.has(file)) return cache.get(file).exports;
    if (file.endsWith(".mjs")) return require(file);
    if (file.endsWith(".css")) return {};
    const module = { exports: {} };
    cache.set(file, module);
    const localRequire = (id) => {
      if (id === "react") return runtime.React;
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
            return load(candidate);
          }
        }
      }
      return require(id);
    };
    new Function("require", "module", "exports", compile(file))(
      localRequire,
      module,
      module.exports,
    );
    return module.exports;
  }
  return { load, jsx };
}

function textOf(node) {
  if (node == null || typeof node === "boolean") return "";
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(textOf).join("");
  return textOf(node.props?.children);
}

function walk(node, visit) {
  if (node == null || typeof node !== "object") return;
  if (Array.isArray(node)) {
    for (const item of node) walk(item, visit);
    return;
  }
  visit(node);
  walk(node.props?.children, visit);
}

function find(tree, predicate) {
  let found = null;
  walk(tree, (node) => {
    if (!found && predicate(node)) found = node;
  });
  return found;
}

function findAll(tree, predicate) {
  const out = [];
  walk(tree, (node) => {
    if (predicate(node)) out.push(node);
  });
  return out;
}

function findButton(tree, { label, text, within } = {}) {
  return find(within || tree, (node) => {
    if (node.type !== "button") return false;
    if (label != null) return node.props?.["aria-label"] === label;
    if (text != null)
      return textOf(node).replace(/\s+/g, " ").trim() === text;
    return false;
  });
}

function findInput(tree) {
  return find(
    tree,
    (node) =>
      node.type === "input" &&
      node.props?.["aria-label"] === "Phone number or contact",
  );
}

function fakeChange(input, value, start = value.length, end = start) {
  const target = { value, selectionStart: start, selectionEnd: end };
  input.props.onChange({ target, currentTarget: target });
}

function fakeSelect(input, start, end = start) {
  const target = { selectionStart: start, selectionEnd: end };
  input.props.onSelect?.({ target, currentTarget: target });
  input.props.onClick?.({ target, currentTarget: target });
}

function baseDial() {
  const contacts = [
    {
      id: "ctc_maya",
      label: "Maya Chen",
      number: "+14155550181",
      queue_id: "q_intake",
    },
    {
      id: "ctc_jordan",
      label: "Jordan Alvarez",
      number: "+14155550182",
      queue_id: "q_referral",
    },
  ];
  const posts = [];
  return {
    posts,
    d: {
      s: {
        contacts,
        queues: [
          { id: "q_intake", name: "General Support" },
          { id: "q_referral", name: "Billing" },
        ],
      },
      post: async (url, body, title) => {
        posts.push({ url, body, title });
        return true;
      },
      agent: { id: "agt_maya", display_name: "Maya Chen" },
      reason: "",
      disabled: false,
      live: false,
      softphoneOn: false,
      phone: null,
      allowed: () => true,
      error: "",
    },
  };
}

test("Dial always shows one dialpad that adds at the caret, deletes, keeps + at the start, and sends nothing", () => {
  const runtime = createRuntime();
  const { load, jsx } = makeLoader(runtime);
  const { Dial } = load(path.join(root, "components/workspace/Interaction.jsx"));
  const { d, posts } = baseDial();
  const element = jsx(Dial, { d });
  let tree = runtime.render(element);

  const label = find(
    tree,
    (node) => node.type === "label" && textOf(node) === "Phone number or contact",
  );
  assert.ok(label, "visible label is rendered");
  const input = findInput(tree);
  assert.equal(label.props.htmlFor, input.props.id);
  assert.equal(input.props.placeholder, "(212) 555-0123");
  assert.equal(input.props["aria-describedby"], "dial-help");

  const pad = find(
    tree,
    (node) =>
      node.type === "div" &&
      node.props?.role === "group" &&
      node.props?.["aria-label"] === "Dialpad",
  );
  assert.ok(pad, "dialpad group is always visible");
  assert.equal(
    findButton(tree, { label: "Dial pad" }),
    null,
    "toggle button is gone",
  );
  assert.equal(
    findButton(tree, { text: "Dial pad" }),
    null,
    "toggle button is gone",
  );
  for (const bad of ["*", "#"]) {
    assert.equal(
      find(pad, (n) => n.type === "button" && textOf(n).trim() === bad),
      null,
      `dialpad has no ${bad}`,
    );
  }
  const KEY_LABEL = {
    "2": "2 ABC",
    "3": "3 DEF",
    "4": "4 GHI",
    "5": "5 JKL",
    "6": "6 MNO",
    "7": "7 PQRS",
    "8": "8 TUV",
    "9": "9 WXYZ",
  };
  const keyLabel = (digit) => KEY_LABEL[digit] || digit;
  for (const digit of "1234567890".split("")) {
    const key = findButton(pad, { label: keyLabel(digit) });
    assert.ok(key, `dialpad has ${digit}`);
  }
  assert.ok(findButton(pad, { label: "Plus" }), "dialpad has plus");
  assert.ok(findButton(pad, { label: "Delete" }), "dialpad has delete");
  const two = findButton(pad, { label: "2 ABC" });
  assert.match(textOf(two), /ABC/);
  assert.ok(findButton(pad, { label: "7 PQRS" }) && /PQRS/.test(textOf(findButton(pad, { label: "7 PQRS" }))));

  const currentPad = () =>
    find(
      tree,
      (node) =>
        node.type === "div" &&
        node.props?.role === "group" &&
        node.props?.["aria-label"] === "Dialpad",
    );
  const tap = (labelName) => {
    const key = findButton(currentPad(), { label: labelName });
    assert.ok(key, `dialpad key ${labelName}`);
    key.props.onClick();
    tree = runtime.render(element);
  };
  for (const digit of "2125550123".split("")) tap(keyLabel(digit));
  let current = findInput(tree);
  assert.equal(current.props.value, "2125550123");
  assert.equal(posts.length, 0, "pressing dialpad keys sends no call");
  assert.match(textOf(tree), /Will call \+1 \(212\) 555-0123/);
  const callButton = findButton(tree, { text: "Call" });
  assert.equal(callButton.props.disabled, false);

  // Caret insert and selection replace.
  const freshRuntime = createRuntime();
  const fresh = makeLoader(freshRuntime);
  const FreshDial = fresh.load(
    path.join(root, "components/workspace/Interaction.jsx"),
  ).Dial;
  const freshBase = baseDial();
  const freshElement = fresh.jsx(FreshDial, { d: freshBase.d });
  let freshTree = freshRuntime.render(freshElement);
  let freshInput = findInput(freshTree);
  fakeChange(freshInput, "212", 1, 1);
  freshTree = freshRuntime.render(freshElement);
  freshInput = findInput(freshTree);
  fakeSelect(freshInput, 1, 1);
  const getFreshPad = () =>
    find(
      freshTree,
      (node) =>
        node.type === "div" &&
        node.props?.role === "group" &&
        node.props?.["aria-label"] === "Dialpad",
    );
  const pressFresh = (labelName) => {
    const key = findButton(getFreshPad(), { label: labelName });
    key.props.onClick();
    freshTree = freshRuntime.render(freshElement);
  };
  pressFresh("9 WXYZ");

  assert.equal(findInput(freshTree).props.value, "2912");
  pressFresh("Delete");
  assert.equal(findInput(freshTree).props.value, "212");
  assert.equal(freshBase.posts.length, 0);

  // Replace a selection.
  freshInput = findInput(freshTree);
  fakeSelect(freshInput, 0, 2);
  pressFresh("7 PQRS");
  assert.equal(findInput(freshTree).props.value, "72");

  // Delete with a selection.
  freshInput = findInput(freshTree);
  fakeSelect(freshInput, 0, 1);
  pressFresh("Delete");
  assert.equal(findInput(freshTree).props.value, "2");

  // Delete skips spaces and punctuation.
  freshInput = findInput(freshTree);
  fakeChange(freshInput, "(212) ", 6, 6);
  freshTree = freshRuntime.render(freshElement);
  freshInput = findInput(freshTree);
  fakeSelect(freshInput, 6, 6);
  pressFresh("Delete");
  assert.equal(findInput(freshTree).props.value, "(21) ");

  // Plus only goes in at the start.
  const plusRuntime = createRuntime();
  const plus = makeLoader(plusRuntime);
  const PlusDial = plus.load(
    path.join(root, "components/workspace/Interaction.jsx"),
  ).Dial;
  const plusBase = baseDial();
  const plusElement = plus.jsx(PlusDial, { d: plusBase.d });
  let plusTree = plusRuntime.render(plusElement);
  const getPad = () =>
    find(
      plusTree,
      (node) =>
        node.type === "div" &&
        node.props?.role === "group" &&
        node.props?.["aria-label"] === "Dialpad",
    );
  const pressPlus = (labelName) => {
    findButton(getPad(), { label: labelName }).props.onClick();
    plusTree = plusRuntime.render(plusElement);
  };
  pressPlus("Plus");
  assert.equal(findInput(plusTree).props.value, "+");
  pressPlus("1");
  assert.equal(findInput(plusTree).props.value, "+1");
  const afterOne = findInput(plusTree);
  fakeSelect(afterOne, 1, 1);
  pressPlus("Plus");
  assert.equal(findInput(plusTree).props.value, "+1", "plus only at the start");
  assert.equal(plusBase.posts.length, 0);

  runtime.unmount();
  freshRuntime.unmount();
  plusRuntime.unmount();
});

test("Dial shows help states, suggestions, wrong reasons, contacts and Enter behavior", async () => {
  const runtime = createRuntime();
  const { load, jsx } = makeLoader(runtime);
  const { Dial } = load(path.join(root, "components/workspace/Interaction.jsx"));
  const { d, posts } = baseDial();
  const element = jsx(Dial, { d });
  let tree = runtime.render(element);

  const help = () => {
    const node = find(tree, (n) => n.props?.id === "dial-help");
    assert.ok(node, "help line exists");
    return node;
  };
  const prefix = () =>
    find(
      tree,
      (node) =>
        node.type === "span" &&
        node.props?.["aria-hidden"] === "true" &&
        textOf(node) === "+1",
    );
  const type = (value, start = value.length, end = start) => {
    const input = findInput(tree);
    fakeChange(input, value, start, end);
    tree = runtime.render(element);
  };
  const pressCall = () => {
    const form = find(tree, (n) => n.type === "form");
    form.props.onSubmit({ preventDefault() {} });
  };

  assert.equal(
    textOf(help()).trim(),
    "Type a 10-digit US or Canada number. For other countries, start with + and the country code.",
  );
  assert.equal(help().props["data-kind"], "empty");
  assert.ok(prefix(), "prefix shows +1 when empty");
  const call = findButton(tree, { text: "Call" });
  assert.equal(call.props.disabled, true);
  assert.equal(textOf(call).trim(), "Call");

  // Empty contacts show all contacts on the right.
  assert.equal(
    findAll(
      tree,
      (node) => node.type === "button" && /Maya Chen|Jordan Alvarez/.test(textOf(node)),
    ).length,
    2,
  );
  assert.equal(findButton(tree, { label: "Dial pad" }), null);

  type("212555");
  assert.equal(help().props["data-kind"], "partial");
  assert.equal(textOf(help()).trim(), "6 of 10 digits");
  assert.ok(prefix());
  assert.equal(findButton(tree, { text: "Call" }).props.disabled, true);

  // Enter on incomplete shows the reason and calls nobody.
  pressCall();
  tree = runtime.render(element);
  assert.equal(posts.length, 0);
  assert.equal(help().props["data-kind"], "wrong");
  assert.match(textOf(help()), /too short/i);
  assert.match(textOf(help()), /10 digits/i);

  type("212555");
  const inputForBlur = findInput(tree);
  inputForBlur.props.onBlur();
  tree = runtime.render(element);
  assert.equal(help().props["data-kind"], "wrong");
  assert.match(textOf(help()), /too short/i);

  // Typing again resets the red state until the next Enter or blur.
  type("2125550");
  assert.equal(help().props["data-kind"], "partial");
  assert.equal(textOf(help()).trim(), "7 of 10 digits");

  // Wrong number whose typing cannot fix it.
  type("21255501234");
  assert.equal(help().props["data-kind"], "wrong");
  assert.match(textOf(help()), /too many digits/i);
  assert.equal(findButton(tree, { text: "Call" }).props.disabled, true);

  type("911");
  assert.equal(help().props["data-kind"], "wrong");
  assert.match(textOf(help()), /regular phone/i);

  // Ready US number.
  type("(212) 555-0123");
  assert.equal(help().props["data-kind"], "ready");
  assert.equal(textOf(help()).trim(), "Will call +1 (212) 555-0123");
  assert.ok(prefix(), "prefix shows +1 for a US/Canada number typed without +");
  assert.equal(findButton(tree, { text: "Call" }).props.disabled, false);
  pressCall();
  await Promise.resolve();
  assert.deepEqual(
    posts.map((p) => p.body),
    [{ action: "outbound", agentId: "agt_maya", destination: "+12125550123" }],
  );

  // Foreign number.
  posts.length = 0;
  type("+44 20 7946 0018");
  assert.equal(help().props["data-kind"], "ready");
  assert.equal(
    textOf(help()).trim(),
    "Will call +442079460018, outside the US and Canada",
  );
  assert.equal(prefix(), null);
  pressCall();
  await Promise.resolve();
  assert.deepEqual(
    posts.map((p) => p.body),
    [{ action: "outbound", agentId: "agt_maya", destination: "+442079460018" }],
  );

  // Suggestion still allows the typed number, and the button fixes it.
  posts.length = 0;
  type("+2125550123");
  assert.equal(help().props["data-kind"], "ready");
  assert.match(textOf(help()), /Did you mean \+1 \(212\) 555-0123\?/);
  const suggest = findButton(tree, { text: "Use +1 (212) 555-0123" });
  assert.ok(suggest, "suggestion button exists");
  pressCall();
  await Promise.resolve();
  assert.deepEqual(
    posts.map((p) => p.body),
    [{ action: "outbound", agentId: "agt_maya", destination: "+2125550123" }],
  );
  posts.length = 0;
  suggest.props.onClick();
  tree = runtime.render(element);
  assert.equal(findInput(tree).props.value, "+1 (212) 555-0123");
  assert.equal(textOf(help()).trim(), "Will call +1 (212) 555-0123");
  pressCall();
  await Promise.resolve();
  assert.deepEqual(
    posts.map((p) => p.body),
    [{ action: "outbound", agentId: "agt_maya", destination: "+12125550123" }],
  );

  // Contact filter by name and pick fills the box.
  type("Maya");
  assert.equal(help().props["data-kind"], "name");
  assert.equal(prefix(), null);
  const contactButtons = findAll(
    tree,
    (node) => node.type === "button" && /Maya Chen|Jordan Alvarez/.test(textOf(node)),
  );
  assert.equal(contactButtons.length, 1);
  assert.match(textOf(contactButtons[0]), /Maya Chen/);
  contactButtons[0].props.onClick();
  tree = runtime.render(element);
  assert.match(findInput(tree).props.value, /415.*555.*0181|4155550181/);
  assert.equal(help().props["data-kind"], "ready");
  assert.equal(findButton(tree, { text: "Call" }).props.disabled, false);

  runtime.unmount();
});

test("Dial keeps digit names as contacts, hides number-miss contacts text, and marks wrong accessibly", () => {
  const runtime = createRuntime();
  const { load, jsx } = makeLoader(runtime);
  const { Dial } = load(path.join(root, "components/workspace/Interaction.jsx"));
  const { d, posts } = baseDial();
  d.s.contacts = [
    { id: "c1", label: "3M Supply", number: "+14155550183", queue_id: "q_intake" },
    { id: "c2", label: "Clinic 2", number: "+14155550184", queue_id: "q_intake" },
    { id: "c3", label: "Clinic 2024", number: "+14155550185", queue_id: "q_intake" },
  ];
  const element = jsx(Dial, { d });
  let tree = runtime.render(element);
  const input = () => findInput(tree);
  const help = () => find(tree, (n) => n.props?.id === "dial-help");
  const contacts = () =>
    find(tree, (n) => n.type === "div" && n.props?.className === "contacts");
  const polite = () =>
    find(
      tree,
      (n) =>
        n.props?.role === "status" &&
        n.props?.["aria-live"] === "polite" &&
        n.props?.className === "sr-only",
    );
  const pad = () =>
    find(
      tree,
      (n) =>
        n.props?.role === "group" && n.props?.["aria-label"] === "Dialpad",
    );
  const prefix = () =>
    find(
      tree,
      (n) =>
        n.type === "span" &&
        n.props?.["aria-hidden"] === "true" &&
        textOf(n) === "+1",
    );
  const type = (value) => {
    fakeChange(input(), value);
    tree = runtime.render(element);
  };

  assert.equal(input().props["aria-invalid"], undefined);
  assert.equal(textOf(polite()), "");
  assert.ok(pad());

  // A number with no matching contact shows no contacts text and keeps the pad.
  type("212555");
  assert.equal(help().props["data-kind"], "partial");
  assert.equal(textOf(contacts()).replace(/\s+/g, " ").trim(), "");
  assert.ok(pad(), "pad still present while a number is typed");
  assert.equal(input().props["aria-invalid"], undefined);
  assert.equal(textOf(polite()), "", "partial counts are not announced");

  // Contact names with digits stay names and show their matches.
  type("3M");
  assert.equal(help().props["data-kind"], "name");
  assert.match(textOf(contacts()), /3M Supply/);
  assert.equal(prefix(), null);
  assert.equal(input().props["aria-invalid"], undefined);
  type("Clinic 2");
  assert.equal(help().props["data-kind"], "name");
  assert.match(textOf(contacts()), /Clinic 2/);
  assert.match(textOf(contacts()), /Clinic 2024/);
  assert.equal(input().props["aria-invalid"], undefined);
  type("Clinic 2024");
  assert.equal(help().props["data-kind"], "name", "matching contact avoids letters error");
  assert.equal(prefix(), null);
  assert.equal(input().props["aria-invalid"], undefined);
  assert.equal(polite().props?.["aria-live"], "polite");

  // Letters with 3+ digits and no contact match are the letters error.
  type("Clinic 9999");
  assert.equal(help().props["data-kind"], "wrong");
  assert.equal(input().props["aria-invalid"], "true");
  assert.equal(textOf(contacts()).replace(/\s+/g, " ").trim(), "");
  assert.match(textOf(polite()), /digits/i);

  // A name with no matches says so.
  type("Zed");
  assert.equal(help().props["data-kind"], "name");
  assert.match(textOf(contacts()), /No contacts match\./);
  assert.equal(input().props["aria-invalid"], undefined);

  // Ready is announced once; partial is silent; wrong is announced.
  type("(212) 555-0123");
  assert.equal(help().props["data-kind"], "ready");
  assert.equal(textOf(polite()).trim(), "Will call +1 (212) 555-0123");
  assert.equal(input().props["aria-invalid"], undefined);
  assert.equal(posts.length, 0);
  type("(212) 555-01");
  assert.equal(help().props["data-kind"], "partial");
  assert.equal(textOf(polite()), "");
  type("911");
  assert.equal(help().props["data-kind"], "wrong");
  assert.equal(input().props["aria-invalid"], "true");
  assert.match(textOf(polite()), /regular phone/i);
  runtime.unmount();
});

test("in-call keypad still groups Keypad tones and sends tones", async () => {
  const originalWindow = globalThis.window;
  globalThis.window = { addEventListener() {}, removeEventListener() {} };
  try {
    const runtime = createRuntime();
    const { load, jsx } = makeLoader(runtime);
    const CallBar = load(
      path.join(root, "components/workspace/CallBar.jsx"),
    ).default;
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
    const agent = {
      id: "agt_maya",
      kind: "agent",
      display_name: "Maya Chen",
      status: "Busy",
      endpoint_value: "",
      skills: [{ skill: "intake" }],
    };
    const posts = [];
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
      reason: "Call in progress",
      post: async (url, body) => {
        posts.push({ url, body });
        return true;
      },
      disabled: false,
      live: true,
      phone: { status: "ready", muted: false, callId: "call-1" },
      softphoneOn: true,
    };
    const element = jsx(CallBar, { d, page: "work" });
    let tree = runtime.render(element);
    findButton(tree, { text: "Keypad" }).props.onClick();
    tree = runtime.render(element);
    const tonesGroup = () =>
      find(
        tree,
        (node) =>
          node.type === "div" &&
          node.props?.role === "group" &&
          node.props?.["aria-label"] === "Keypad tones",
      );
    assert.ok(tonesGroup(), "in-call keypad is grouped as Keypad tones");
    assert.equal(
      find(
        tree,
        (node) =>
          node.props?.role === "group" &&
          node.props?.["aria-label"] === "Dialpad",
      ),
      null,
    );
    for (const label of ["1", "*", "0", "#"]) {
      const btn = findButton(tonesGroup(), { text: label });
      assert.ok(btn, `in-call keypad has ${label}`);
      btn.props.onClick();
      tree = runtime.render(element);
      await Promise.resolve();
    }
    assert.deepEqual(
      posts.map((p) => p.body),
      [
        { action: "dtmf", digits: "1" },
        { action: "dtmf", digits: "*" },
        { action: "dtmf", digits: "0" },
        { action: "dtmf", digits: "#" },
      ],
    );
    runtime.unmount();
  } finally {
    if (originalWindow === undefined) delete globalThis.window;
    else globalThis.window = originalWindow;
  }
});
