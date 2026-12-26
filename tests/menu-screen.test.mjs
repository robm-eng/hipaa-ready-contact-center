import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { canUseButton, permissionsForRole } from "../lib/access.mjs";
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
  if (file.endsWith("components/workspace/useDesk.js")) {
    return { request: () => Promise.resolve({}) };
  }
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

const file = (...parts) => path.join(root, ...parts);
const MenuPage = loadFile(file("components/menu/MenuPage.jsx")).default;
const Dialogs = loadFile(file("components/menu/Dialogs.jsx"));
const TestPanel = loadFile(file("components/menu/TestPanel.jsx")).default;
const TestTrail = loadFile(file("components/menu/TestTrail.jsx")).default;
const CallerScript = loadFile(file("components/menu/CallerScript.jsx")).default;
const PhoneMenu = loadFile(file("components/menu/PhoneMenu.jsx")).default;
const Settings = loadFile(file("components/workspace/Settings.jsx")).default;

const LINES = [
  { id: "q_intake", name: "General Support", hasStaff: true, afterHoursMessage: "" },
  { id: "q_referral", name: "Billing", hasStaff: true, afterHoursMessage: "" },
  { id: "q_triage", name: "Tier 2 Triage", hasStaff: false, afterHoursMessage: "" },
];

function content(overrides = {}) {
  return {
    greeting: "Thank you for calling Contact Center.",
    keys: [
      {
        digit: "1",
        words: "to speak with someone",
        when: "first",
        ending: { kind: "line", lineId: "q_intake" },
      },
      {
        digit: "2",
        words: "for billing",
        when: "later",
        ending: { kind: "line", lineId: "q_referral" },
      },
      {
        digit: "3",
        words: "for tier 2 triage",
        when: "later",
        ending: { kind: "line", lineId: "q_triage" },
      },
      {
        digit: "4",
        words: "to request a callback",
        when: "later",
        ending: { kind: "callback", lineId: "q_intake" },
      },
    ],
    silence: { lineId: "q_intake" },
    ...overrides,
  };
}

function versionOne() {
  return content({
    greeting: "Thank you for calling Northstar Home Health.",
    keys: [
      { digit: "1", words: "to speak with someone", when: "first", ending: { kind: "line", lineId: "q_intake" } },
      { digit: "2", words: "for referrals", when: "later", ending: { kind: "line", lineId: "q_referral" } },
    ],
  });
}

function makeNumber(overrides = {}) {
  return {
    number: "+14155550190",
    label: "Main line",
    rev: 4,
    live: {
      version: 2,
      content: content(),
      by: "Maya Chen",
      at: "2026-12-20T15:04:00.000Z",
      starting: false,
      problems: [],
      fallback: false,
    },
    draft: null,
    versions: [
      { version: 2, content: content(), by: "Maya Chen", at: "2026-12-20T15:04:00.000Z", from: null },
      { version: 1, content: versionOne(), by: null, at: "2026-11-18T15:00:00.000Z", from: null },
    ],
    ...overrides,
  };
}

const noop = () => {};
const render = (Component, props) => renderToStaticMarkup(React.createElement(Component, props));
const decode = (text) =>
  text
    .replace(/&#x27;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">");
const visible = (markup) => decode(markup.replace(/<[^>]+>/g, " ")).replace(/\s+/g, " ");

function buttonList(markup) {
  return [...markup.matchAll(/<button\b([^>]*)>([\s\S]*?)<\/button>/g)].map((match) => ({
    attrs: match[1],
    text: visible(match[2]),
    raw: match[0],
  }));
}
function findButton(markup, label) {
  return buttonList(markup).find((button) => button.text === label);
}
function findButtonByAria(markup, label) {
  const escaped = label.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return buttonList(markup).find((button) =>
    new RegExp(`aria-label="${escaped}"`).test(button.attrs),
  );
}

function page(overrides = {}) {
  const number = overrides.number ?? makeNumber();
  return render(MenuPage, {
    number,
    numbers: [number],
    lines: LINES,
    canEdit: true,
    content: content(),
    checks: { problems: [], warnings: [] },
    dirty: false,
    busy: "",
    status: "",
    conflict: "",
    actionError: null,
    putBackStopped: null,
    selectedIndex: -1,
    onSelectNumber: noop,
    onSelectKey: noop,
    onChange: noop,
    onSaveDraft: noop,
    onDiscardDraft: noop,
    onPublish: noop,
    onReload: noop,
    onPutBack: noop,
    onView: noop,
    onCloseStopped: noop,
    ...overrides,
  });
}

test("editor shows the caller preview top to bottom, edit fields, try it and versions", () => {
  const markup = page();
  const text = visible(markup);
  assert.ok(text.includes("Phone menu"));
  assert.ok(text.includes("Main line, +1 (415) 555-0190"));
  assert.equal(markup.includes("menu-number-picker"), false);
  assert.ok(text.includes("What callers hear"));
  assert.equal(text.includes("The whole message"), false);
  assert.equal(text.includes("Keys read right away"), false);
  assert.ok(text.includes("Thank you for calling Contact Center. Press 1 to speak with someone."));
  assert.ok(text.includes("4 second pause"));
  assert.ok(text.includes("Press 2 for billing, 3 for tier 2 triage, or 4 to request a callback. Or stay on the line."));
  assert.ok(text.includes("No key pressed: goes to General Support"));
  assert.ok(text.includes("Right away, after the greeting"));
  assert.ok(text.includes("After the 4 second pause"));
  assert.ok(text.includes("Edit menu"));
  assert.ok(text.includes("Add key"));
  assert.ok(text.includes("4 of 8"));
  assert.ok(text.includes("When no key is pressed"));
  assert.ok(text.includes("Try it"));
  assert.ok(text.includes("Nothing is dialed and no phone rings."));
  assert.equal(buttonList(markup).filter((b) => /^Press [0-9]$/.test(b.attrs.match(/aria-label="([^"]+)"/)?.[1] || "")).length, 10);
  assert.ok(findButton(markup, "Say nothing"));
  assert.ok(findButton(markup, "Save draft"));
  assert.ok(findButton(markup, "Discard draft"));
  assert.ok(findButton(markup, "Publish"));
  assert.ok(findButton(markup, "Move up") === undefined);
  assert.ok(findButton(markup, "Remove key") === undefined);

  const greetingAt = text.indexOf("Thank you for calling Contact Center.");
  const pauseAt = text.indexOf("4 second pause");
  const restAt = text.indexOf("Press 2 for billing");
  const silenceAt = text.indexOf("No key pressed: goes to");
  const tryAt = text.indexOf("Try it");
  assert.ok(greetingAt >= 0 && greetingAt < pauseAt);
  assert.ok(pauseAt < restAt && restAt < silenceAt && silenceAt < tryAt);
  const editAt = text.indexOf("Edit menu");
  const versionsAt = text.indexOf("Versions");
  // One column reads caller message, editor, try it, versions; the editor
  // comes first in the source so keyboard order matches on narrow screens.
  assert.ok(silenceAt < editAt && editAt < tryAt && tryAt < versionsAt);
  assert.ok(markup.indexOf("menu-layout") < markup.indexOf("menu-caller"));
  assert.ok(markup.indexOf("menu-caller") < markup.indexOf("menu-edit"));
  assert.ok(markup.indexOf("menu-edit") < markup.indexOf("menu-test"));
  assert.ok(markup.indexOf("menu-test") < markup.indexOf("menu-versions"));
  assert.ok(markup.indexOf("Edit menu") > markup.indexOf("menu-layout"));
  assert.equal(markup.includes("menu-title"), false);

  assert.ok(text.includes("Versions"));
  const liveAt = text.indexOf("Version 2, live");
  const oldAt = text.indexOf("Version 1");
  assert.ok(liveAt >= 0 && liveAt < oldAt);
  assert.ok(text.includes("Published by Maya Chen"));
  assert.ok(text.includes("Menu before the builder"));
  assert.ok(findButton(markup, "View"));
  assert.ok(findButtonByAria(markup, "View version 2"));
  assert.ok(findButtonByAria(markup, "Put back version 1"));
  assert.equal(findButtonByAria(markup, "Put back version 2"), undefined);
  assert.ok(findButton(markup, "View").attrs.includes('class="rowlink"'));
  assert.ok(findButton(markup, "Put back").attrs.includes('class="rowlink"'));
});

test("Publish is disabled and says No changes when there are no edits and no draft", () => {
  const clean = page();
  assert.ok(/disabled/.test(findButton(clean, "Publish").attrs));
  assert.ok(visible(clean).includes("No changes"));

  const drafted = page({
    number: makeNumber({ draft: { content: content(), by: "Maya Chen", at: "2026-12-21T15:00:00.000Z" } }),
  });
  assert.equal(/disabled/.test(findButton(drafted, "Publish").attrs), false);
  assert.ok(visible(drafted).includes("Ready to publish"));
  assert.equal(visible(drafted).includes("No changes"), false);

  const edited = page({ dirty: true });
  assert.equal(/disabled/.test(findButton(edited, "Publish").attrs), false);
  assert.ok(visible(edited).includes("Unsaved changes"));
  assert.ok(visible(edited).includes("Ready to publish"));
});

test("the number picker appears only when more than one number exists", () => {
  const first = makeNumber();
  const second = makeNumber({ number: "+14155550191", label: "Referral line" });
  const markup = page({ number: first, numbers: [first, second] });
  assert.ok(markup.includes("menu-number-picker"));
  const text = visible(markup);
  assert.ok(text.includes("Number"));
  assert.ok(text.includes("Main line, +1 (415) 555-0190"));
  assert.ok(text.includes("Referral line, +1 (415) 555-0191"));
  assert.ok(markup.includes('<option value="+14155550190" selected="">'));
});

test("opening a key shows its fields, only free digits, and move/remove buttons", () => {
  const markup = page({ selectedIndex: 1 });
  const text = visible(markup);
  assert.ok(markup.includes('aria-expanded="true"'));
  assert.ok(text.includes("Key pressed"));
  assert.ok(text.includes("When it is read out"));
  assert.ok(text.includes("Right away, after the greeting"));
  assert.ok(text.includes("After the 4 second pause"));
  assert.ok(text.includes("Works, but isn't read out"));
  assert.ok(text.includes("Words after “Press 2”"));
  assert.equal(text.includes("Words callers hear"), false);
  assert.ok(text.includes("Where it leads"));
  assert.ok(text.includes("Go to a line"));
  assert.ok(text.includes("Ask for a callback"));
  assert.ok(text.includes("Say a message and hang up"));
  const digitSelect = markup.match(/Key pressed<select[\s\S]*?<\/select>/)?.[0] || "";
  const options = [...digitSelect.matchAll(/value="([^"]*)"/g)].map((m) => m[1]);
  assert.deepEqual(options, ["2", "5", "6", "7", "8", "9", "0"]);
  assert.ok(findButton(markup, "Move up"));
  assert.ok(findButton(markup, "Move down"));
  assert.ok(findButton(markup, "Remove key"));
  assert.equal(/disabled/.test(findButton(markup, "Move up").attrs), false);

  const firstOpen = page({ selectedIndex: 0 });
  assert.ok(/disabled/.test(findButton(firstOpen, "Move up").attrs));
  assert.ok(firstOpen.includes("to speak with someone"));
  const lastOpen = page({ selectedIndex: 3 });
  assert.ok(/disabled/.test(findButton(lastOpen, "Move down").attrs));
  assert.ok(visible(lastOpen).includes("Line for the callback"));

  const pressWords = content();
  pressWords.keys[1] = { ...pressWords.keys[1], words: "Press 2 for referrals" };
  const hinted = page({ content: pressWords, selectedIndex: 1, dirty: true });
  const hintText = visible(hinted);
  assert.ok(hintText.includes("The menu already says “Press 2”."));
  assert.ok(hintText.includes("Start with “to” or “for”"));
  assert.equal(/disabled/.test(findButton(hinted, "Publish").attrs), false);
  assert.equal(visible(page({ selectedIndex: 1 })).includes("The menu already says"), false);
});

test("problems appear beside the field they concern and block publishing; warnings do not", () => {
  const checks = {
    problems: [
      { code: "greeting_empty", key: "greeting", message: "Write a greeting callers hear first." },
      { code: "words_empty", key: "2", message: "Key 2 needs words to read out." },
      { code: "too_long", key: null, message: "The whole menu is too long." },
      { code: "silence_line", key: "silence", message: "Choose a line for callers who press nothing." },
      { code: "exact", key: "exactWords", message: "A draft cannot keep the old typed prompt." },
    ],
    warnings: [{ code: "no_staff", key: "3", message: "Nobody has the Tier 2 Triage skill." }],
  };
  const markup = page({ checks, selectedIndex: -1 });
  const text = visible(markup);
  assert.ok(text.includes("5 problems left to fix"));
  const publish = findButton(markup, "Publish");
  assert.ok(/disabled/.test(publish.attrs));
  assert.ok(text.includes("Write a greeting callers hear first."));
  assert.ok(text.includes("Key 2 needs words to read out."));
  assert.ok(text.includes("The whole menu is too long."));
  assert.ok(text.includes("Choose a line for callers who press nothing."));
  assert.ok(text.includes("A draft cannot keep the old typed prompt."));
  assert.ok(text.includes("Warning: Nobody has the Tier 2 Triage skill."));

  const greetingAt = markup.indexOf("<textarea");
  assert.ok(markup.indexOf("Write a greeting callers hear first.") > greetingAt);
  const row2 = markup.indexOf('data-key-row="1"');
  const row3 = markup.indexOf('data-key-row="2"');
  const key2At = markup.indexOf("Key 2 needs words to read out.");
  assert.ok(key2At > row2 && key2At < row3);
  assert.ok(markup.indexOf("The whole menu is too long.") < greetingAt);
  assert.ok(markup.indexOf("Choose a line for callers who press nothing.") > markup.indexOf("When no key is pressed"));

  const warningOnly = page({
    dirty: true,
    checks: { problems: [], warnings: checks.warnings },
  });
  const warningText = visible(warningOnly);
  assert.ok(warningText.includes("Ready to publish, with warnings"));
  assert.equal(/disabled/.test(findButton(warningOnly, "Publish").attrs), false);
  assert.ok(warningText.includes("Warning: Nobody has the Tier 2 Triage skill."));
});

test("try it lists what the caller hears and where the call ends, and says nothing is dialed", () => {
  const initial = render(TestPanel, { content: content(), lines: LINES });
  assert.ok(visible(initial).includes("Nothing is dialed and no phone rings."));
  assert.ok(findButton(initial, "Say nothing"));
  assert.equal((initial.match(/aria-label="Press [0-9]"/g) || []).length, 10);
  assert.equal(initial.includes("menu-test-trail"), false);
  assert.equal(initial.includes("Caller hears"), false);

  const broken = render(TestPanel, { content: content({ greeting: "" }), lines: LINES });
  assert.equal(broken.includes("The menu cannot be tried"), false);
  assert.equal(broken.includes("menu-test-trail"), false);

  const trail = render(TestTrail, {
    trail: [
      { who: "menu", text: "Thank you for calling Contact Center. Press 1 for intake." },
      { who: "caller", text: "2" },
      { who: "end", ending: { kind: "line", lineId: "q_referral" } },
    ],
    lines: LINES,
  });
  const traceText = visible(trail);
  assert.equal(traceText.includes("Thank you for calling Contact Center."), false);
  assert.ok(traceText.includes("Pressed 2"));
  assert.ok(traceText.includes("Ends"));
  assert.ok(traceText.includes("Goes to Billing"));

  const wrong = render(TestTrail, {
    trail: [
      { who: "menu", text: "Thank you for calling Contact Center. Press 1 for intake." },
      { who: "caller", text: "9" },
      { who: "menu", text: "That was not a valid choice. Press 2 for billing." },
    ],
    lines: LINES,
  });
  const wrongText = visible(wrong);
  assert.ok(wrongText.includes("Pressed 9"));
  assert.ok(wrongText.includes("Caller hears again"));
  assert.ok(wrongText.includes("That was not a valid choice."));
  assert.equal(wrongText.includes("Thank you for calling Contact Center."), false);

  const withPause = render(TestTrail, {
    trail: [
      { who: "menu", text: "Thank you for calling Contact Center. Press 1 for intake." },
      { who: "menu", text: "Press 2 for billing." },
    ],
    lines: LINES,
  });
  assert.equal(withPause, "");

  const messageEnd = render(TestTrail, {
    trail: [
      { who: "caller", text: "4" },
      { who: "end", ending: { kind: "message", text: "We are at 12 Sample Street. Goodbye." } },
    ],
    lines: LINES,
  });
  const messageText = visible(messageEnd);
  assert.ok(messageText.includes("Pressed 4"));
  assert.ok(messageText.includes("Caller hears"));
  assert.ok(messageText.includes("We are at 12 Sample Street. Goodbye."));
  assert.ok(messageText.includes("Ends"));
  assert.ok(messageText.includes("Hangs up"));

  const silence = render(TestTrail, {
    trail: [
      { who: "caller", text: "Said nothing" },
      { who: "end", ending: { kind: "line", lineId: "q_intake" } },
    ],
    lines: LINES,
  });
  assert.ok(visible(silence).includes("Said nothing"));
  assert.ok(visible(silence).includes("Goes to General Support"));

  const empty = render(TestTrail, { trail: [], lines: LINES });
  assert.equal(empty, "");
  const failure = render(TestTrail, { trail: [], lines: LINES, failure: "Fix the problems first." });
  assert.ok(visible(failure).includes("Fix the problems first."));
});

test("publish confirm names caller changes, keeps old-menu note, saves draft first and shows errors", () => {
  const number = makeNumber();
  const changed = content({
    keys: content().keys.map((key) =>
      key.digit === "3" ? { ...key, ending: { kind: "line", lineId: "q_referral" } } : key,
    ),
  });
  const markup = render(Dialogs.PublishDialog, {
    number,
    content: changed,
    lines: LINES,
    dirty: true,
    busy: "",
    error: null,
    onCancel: noop,
    onConfirm: noop,
  });
  const text = visible(markup);
  assert.ok(markup.includes('role="dialog"'));
  assert.ok(text.includes("Publish this menu?"));
  assert.ok(text.includes("Key 3 now goes to Billing."));
  assert.ok(text.includes("Callers already in the menu keep the old one."));
  assert.ok(text.includes("Your draft is saved first."));
  assert.ok(text.includes("Main line, +1 (415) 555-0190"));
  assert.ok(findButton(markup, "Publish version 3"));
  assert.ok(findButton(markup, "Cancel"));

  const same = render(Dialogs.PublishDialog, {
    number,
    content: content(),
    lines: LINES,
    dirty: false,
    busy: "",
    error: null,
    onCancel: noop,
    onConfirm: noop,
  });
  assert.ok(visible(same).includes("This is the same menu as the live one."));
  assert.equal(visible(same).includes("Your draft is saved first."), false);

  const failed = render(Dialogs.PublishDialog, {
    number,
    content: changed,
    lines: LINES,
    dirty: true,
    busy: "",
    error: {
      message: "The menu cannot go live.",
      problems: [{ code: "line", key: "3", message: "Key 3 goes to a line that was removed." }],
    },
    onCancel: noop,
    onConfirm: noop,
  });
  assert.ok(visible(failed).includes("The menu cannot go live."));
  assert.ok(visible(failed).includes("Key 3 goes to a line that was removed."));
  assert.ok(findButton(failed, "Publish version 3"));
});

test("after publishing the page says the new version is live for new callers", () => {
  const markup = page({ status: "Version 3 is live. New callers hear it now." });
  assert.ok(visible(markup).includes("Version 3 is live. New callers hear it now."));
  assert.ok(markup.includes('role="status"'));
});

test("put back confirmation describes the new version and keeps old-menu note", () => {
  const number = makeNumber();
  const version = number.versions[1];
  const markup = render(Dialogs.PutBackDialog, {
    number,
    version,
    lines: LINES,
    busy: "",
    error: null,
    onCancel: noop,
    onConfirm: noop,
  });
  const text = visible(markup);
  assert.ok(text.includes("Put back version 1?"));
  assert.ok(text.includes("saved as a new version"));
  assert.ok(text.includes("Callers already in the menu keep the old one."));
  assert.ok(text.includes("Greeting now says “Thank you for calling Northstar Home Health.”"));
  assert.ok(findButton(markup, "Put back version 1"));
  assert.ok(findButton(markup, "Cancel"));
});

test("put back stopped lists fixes and says nothing changed", () => {
  const number = makeNumber();
  const stopped = {
    version: 2,
    message: "Version 2 cannot go live.",
    problems: [
      { code: "missing_line", key: "2", message: "Key 2 goes to Billing, which was removed." },
      { code: "no_staff", key: "3", message: "Nobody has the Tier 2 Triage skill." },
    ],
  };
  const markup = page({ putBackStopped: stopped });
  const text = visible(markup);
  assert.ok(text.includes("Put back version 2 stopped"));
  assert.equal(text.includes("Not live"), false);
  assert.ok(text.includes("Key 2 goes to Billing, which was removed."));
  assert.ok(text.includes("Nobody has the Tier 2 Triage skill."));
  assert.ok(text.includes("Version 2 cannot go live."));
  assert.ok(text.includes("Nothing live changed. Callers still hear version 2."));
  assert.ok(findButton(markup, "Close"));
  const v2At = text.indexOf("Version 2, live");
  const v1At = text.indexOf("Version 1 ");
  const stoppedAt = text.indexOf("Put back version 2 stopped");
  assert.ok(v2At >= 0 && v2At < stoppedAt && stoppedAt < v1At);

  const starting = page({
    number: makeNumber({
      live: { version: null, content: content(), by: null, at: null, starting: true, problems: [], fallback: false },
      versions: [],
    }),
    putBackStopped: { version: 1, message: "Cannot go live.", problems: [] },
  });
  assert.ok(visible(starting).includes("Nothing live changed. Callers still hear the starting menu."));
  assert.ok(visible(starting).includes("Cannot go live."));
});

test("a 409 keeps user text, names who changed the menu and offers Reload", () => {
  const edited = content({ greeting: "My unsaved greeting for callers." });
  const markup = page({
    content: edited,
    dirty: true,
    conflict: "Luis Ortega changed this menu. Reload to see it.",
  });
  const text = visible(markup);
  assert.ok(text.includes("Luis Ortega changed this menu. Reload to see it."));
  assert.ok(findButton(markup, "Reload"));
  assert.ok(markup.includes("My unsaved greeting for callers."));
  assert.equal(text.includes("Draft saved."), false);
  assert.equal(text.includes("Unsaved changes"), true);

  const failed = page({
    content: edited,
    dirty: true,
    actionError: {
      message: "Could not save the draft. The site did not answer.",
      problems: [{ code: "size", message: "The menu is too large to save." }],
    },
  });
  const failedText = visible(failed);
  assert.ok(failedText.includes("Could not save the draft. The site did not answer."));
  assert.ok(failedText.includes("The menu is too large to save."));
  assert.ok(failedText.includes("My unsaved greeting for callers."));
  assert.equal(failedText.includes("Draft saved."), false);
  assert.equal(/"Draft saved\./.test(failedText), false);
});

test("a live fallback shows a top notice saying callers hear the starting menu and why", () => {
  const number = makeNumber({
    live: {
      version: 2,
      content: content(),
      by: "Maya Chen",
      at: "2026-12-20T15:04:00.000Z",
      starting: false,
      problems: [{ code: "missing_line", key: "2", message: "Key 2 goes to Billing, which was removed." }],
      fallback: true,
    },
  });
  const markup = page({ number });
  const text = visible(markup);
  assert.ok(text.includes("Callers are hearing the starting menu."));
  assert.ok(text.includes("Key 2 goes to Billing, which was removed."));
  assert.ok(markup.indexOf("Callers are hearing the starting menu.") < markup.indexOf("menu-layout"));

  const bare = page({
    number: makeNumber({
      live: { version: 2, content: content(), by: null, at: null, starting: false, problems: [], fallback: true },
    }),
  });
  assert.ok(visible(bare).includes("Callers are hearing the starting menu."));
  assert.ok(visible(bare).includes("no longer passes checks against the current lines"));
});

test("a supervisor sees a read-only page with try it and versions, and no edit or save controls", () => {
  const markup = page({ canEdit: false });
  const text = visible(markup);
  assert.ok(text.includes("You can look at the menu but not change it."));
  assert.equal(text.includes("Updates as you type"), false);
  assert.ok(text.includes("A wrong key says"));
  assert.equal(/admin|supervisor/i.test(markup), false);
  assert.equal(/admin|supervisor/i.test(markup.replace(/<[^>]+>/g, " ")), false);
  assert.ok(text.includes("Menu settings"));
  assert.ok(text.includes("Greeting"));
  assert.ok(text.includes("Right away, after the greeting"));
  assert.ok(text.includes("Goes to Billing"));
  assert.ok(text.includes("Try it"));
  assert.ok(findButton(markup, "Say nothing"));
  assert.ok(findButtonByAria(markup, "View version 2"));
  assert.ok(findButtonByAria(markup, "Put back version 1") === undefined);
  assert.equal(findButton(markup, "Save draft"), undefined);
  assert.equal(findButton(markup, "Discard draft"), undefined);
  assert.equal(findButton(markup, "Publish"), undefined);
  assert.equal(findButton(markup, "Add key"), undefined);
  assert.equal(findButton(markup, "Remove key"), undefined);
  assert.equal(markup.includes("<textarea"), false);
  assert.equal(markup.includes("Edit menu"), false);
  assert.equal(markup.includes("menu-number-picker"), false);
});

test("PhoneMenu shows only when permissions include state:full and starts loading for supervisor and admin", () => {
  const permissions = (role) => permissionsForRole([], role);
  assert.equal(render(PhoneMenu, { access: { permissions: permissions("agent") } }), "");
  assert.equal(render(PhoneMenu, { access: { person: { role: "admin" } } }), "");
  assert.equal(render(PhoneMenu, { access: null }), "");
  assert.equal(render(PhoneMenu, { access: { permissions: [] } }), "");
  for (const role of ["supervisor", "admin"]) {
    const markup = render(PhoneMenu, { access: { person: { role }, permissions: permissions(role) } });
    const text = visible(markup);
    assert.ok(text.includes("Phone menu"), role);
    assert.ok(text.includes("Loading phone menu…"), role);
  }
});

function desk() {
  return {
    s: {
      queues: [],
      signatureEnforced: true,
      settings: { connectionId: "", fromNumber: "" },
      testRun: null,
    },
    state: { signatureEnforced: true, testRun: null },
    agent: { id: "agt_maya", endpoint_value: "" },
    staff: [],
    post: () => {},
    live: false,
    disabled: false,
    call: null,
    wrap: null,
    softphoneOn: false,
  };
}

function renderSettings(props = {}) {
  return renderToStaticMarkup(
    React.createElement(Settings, {
      d: desk(),
      privacy: false,
      dirtyRef: { current: false },
      ...props,
    }),
  );
}

test("Setup includes the Phone menu section for supervisors and admins only", () => {
  const permissions = (role) => permissionsForRole([], role);
  for (const role of ["supervisor", "admin"]) {
    const markup = renderSettings({
      access: { person: { id: "person_1", role }, permissions: permissions(role) },
      section: "phone-menu",
    });
    assert.ok(visible(markup).includes("Phone menu"), role);
    assert.ok(visible(markup).includes("Loading phone menu…"), role);
    assert.ok(markup.includes('href="#setup/phone-menu"'), role);
  }
  const agent = renderSettings({
    access: { person: { id: "person_3", role: "agent" }, permissions: permissions("agent") },
  });
  assert.equal(visible(agent).includes("Phone menu"), false);
  const legacy = renderSettings();
  assert.equal(visible(legacy).includes("Phone menu"), false);
  const privacy = renderSettings({
    privacy: true,
    access: { person: { id: "person_1", role: "admin" }, permissions: permissions("admin") },
  });
  assert.equal(visible(privacy).includes("Phone menu"), false);
});

test("menu buttons and screens use permission buttons, never role words", () => {
  const permissions = (role) => permissionsForRole([], role);
  assert.equal(canUseButton("agent", "menuView"), false);
  assert.equal(canUseButton(permissions("agent"), "menuView"), false);
  assert.equal(canUseButton(permissions("agent"), "menuEdit"), false);
  assert.equal(canUseButton("supervisor", "menuView"), false);
  assert.equal(canUseButton(permissions("supervisor"), "menuView"), true);
  assert.equal(canUseButton(permissions("supervisor"), "menuEdit"), false);
  assert.equal(canUseButton(permissions("admin"), "menuEdit"), true);
  const dir = file("components/menu");
  for (const name of readdirSync(dir)) {
    if (!/\.(jsx?|mjs|css)$/.test(name)) continue;
    const source = readFileSync(path.join(dir, name), "utf8");
    assert.equal(/\b(admin|supervisor)\b/i.test(source), false, `${name} names a role`);
  }
});
