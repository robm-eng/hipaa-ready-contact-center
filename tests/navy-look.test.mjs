import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const read = (file) => readFileSync(file, "utf8");

test("table row rules keep the top line on tbody row headers", () => {
  const css = read("components/workspace/ui.css");
  assert.match(css, /\.cc thead th,\s*\.cc tbody tr:first-child > \* \{\s*border-top: 0;\s*\}/);
  assert.equal(css.includes(".cc :is(th, tbody tr:first-child td)"), false);
});

test("listening bar buttons keep a 44px target at phone width", () => {
  const css = read("components/supervision/supervision.css");
  assert.match(
    css,
    /@container sheet \(max-width: 560px\) \{\s*\.cc \.supervision-session-bar \.bar-actions button,\s*\.cc \.supervision-session-bar \.supervision-target-picker select,\s*\.cc \.supervision-notice button \{\s*min-height: 44px;/,
  );
});

test("supervisor line pick buttons keep a 44px target at phone width", () => {
  const css = read("components/supervision/supervision.css");
  assert.match(
    css,
    /@container sheet \(max-width: 560px\) \{[\s\S]*?\.cc \.sheet \.lines-table button\.rowlink:not\(:disabled\) \{\s*display: inline-flex;\s*align-items: center;\s*min-height: 44px;/,
  );
});

test("supervisor lines table labels facts in two columns at phone width", () => {
  const jsx = read("components/lines/WaitingOrder.jsx");
  assert.match(jsx, /<table className="lines-table lines-order">/);
  for (const label of ["Waiting", "Oldest", "Longest wait", "Free staff"]) {
    assert.ok(jsx.includes(`data-label="${label}"`), `missing fact label ${label}`);
  }
  const css = read("components/lines/lines.css");
  const block = css.slice(css.indexOf("@container sheet (max-width: 700px)"));
  assert.match(
    block,
    /@container sheet \(max-width: 700px\) \{\s*\.cc \.lines-table-wrap \.lines-table\.lines-order tbody tr \{\s*display: grid;\s*grid-template-columns: repeat\(2, minmax\(0, 1fr\)\);/,
  );
  assert.match(
    block,
    /\.cc \.lines-table-wrap \.lines-table\.lines-order td:first-child \{\s*grid-column: 1 \/ -1;/,
  );
  assert.match(
    block,
    /\.cc \.lines-table-wrap \.lines-table\.lines-order td::before \{\s*content: attr\(data-label\);\s*position: static;/,
  );
});

test("supervisor hides an empty Waiting column and spaces sections evenly", () => {
  const jsx = read("components/lines/WaitingOrder.jsx");
  assert.match(jsx, /\{\(showEmpty \|\| waiting\.rows\.length > 0\) && \(/);
  const ops = read("components/workspace/Operations.jsx");
  assert.match(ops, /const order = waitingOrderView\(d\.state, d\.now\);/);
  assert.match(ops, /className=\{"board-cols" \+ \(order\.rows\.length \? "" : " single"\)\}/);
  assert.match(ops, /<WaitingOrder\s+waiting=\{order\}/);
  const css = read("components/workspace/workspace.css");
  assert.match(
    css,
    /\.cc \.board-cols \{\s*display: grid;\s*grid-template-columns: minmax\(0, 3fr\) minmax\(0, 2fr\);\s*gap: 0 32px;\s*padding-top: 24px;\s*\}/,
  );
  assert.match(css, /\.cc \.board-cols\.single \{\s*grid-template-columns: minmax\(0, 1fr\);\s*\}/);
  assert.match(
    css,
    /@container sheet \(max-width: 900px\) \{\s*\.cc \.board-cols \{\s*grid-template-columns: minmax\(0, 1fr\);\s*gap: 24px;/,
  );
});

test("phone-width controls, nav links and side links keep a 44px target", () => {
  const css = read("components/workspace/workspace.css");
  const block = css.slice(css.indexOf("@container app (max-width: 440px)"));
  assert.ok(block.length > 0, "missing phone-width container query");
  assert.match(
    block,
    /\.cc :is\(button, select, textarea, input:not\(\[type="checkbox"\], \[type="radio"\], \[type="range"\]\)\) \{\s*min-height: 44px;/,
  );
  assert.match(
    block,
    /\.cc :is\(\.me select, footer select, \.callbar \.bar-actions button, \.contacts button\) \{\s*min-height: 44px;/,
  );
  assert.match(
    block,
    /\.cc nav:not\(\.sidelist\) a \{\s*display: flex;\s*align-items: center;\s*min-height: 44px;\s*padding: 0 9px;/,
  );
  assert.match(block, /\.cc nav:not\(\.sidelist\) a svg \{\s*display: none;/);
  assert.match(block, /\.cc label\.check \{\s*min-height: 44px;/);
  assert.match(
    block,
    /\.cc \.section-head > a,\s*\.cc \.side \.section-head > :is\(a, button\),\s*\.cc \.side \.worklist button\.text,\s*\.cc \.side footer \.foot-actions :is\(a, button\.text\) \{\s*display: inline-flex;\s*align-items: center;\s*min-height: 44px;/,
  );
  assert.match(
    block,
    /\.cc \.sheet \.lines-table button\.rowlink:not\(:disabled\),\s*\.cc \.sheet \.section-head > button\.text:not\(:disabled\) \{\s*display: inline-flex;\s*align-items: center;\s*min-height: 44px;/,
  );
  assert.match(
    css,
    /@container app \(max-width: 600px\) \{\s*\.cc nav:not\(\.sidelist\) a svg \{\s*display: none;\s*\}\s*\}/,
  );
  assert.match(
    css,
    /@container app \(max-width: 440px\) \{\s*\.cc nav:not\(\.sidelist\) \{\s*padding-inline: 4px;\s*\}\s*\.cc nav:not\(\.sidelist\) a \{\s*padding: 0 4px;\s*font-size: 12px;\s*\}\s*\}/,
  );
});

test("phone bar aligns the product name and scroll strips fade at the cut edge", () => {
  const css = read("components/workspace/workspace.css");
  assert.match(css, /\.cc \.product \{\s*padding: 0;\s*margin: 0;\s*\}/);
  const ui = read("components/workspace/ui.css");
  assert.match(ui, /\.cc \[data-scroll-fade="right"\] \{\s*-webkit-mask-image: linear-gradient\(to right, #000 calc\(100% - var\(--scroll-fade\)\), transparent\);\s*mask-image: linear-gradient\(to right, #000 calc\(100% - var\(--scroll-fade\)\), transparent\);/);
  assert.match(ui, /\.cc \[data-scroll-fade="both"\] \{/);
  const hook = read("components/workspace/scroll-fade.mjs");
  assert.match(hook, /el\.dataset\.scrollFade = left && right \? "both" : left \? "left" : "right";/);
  assert.match(hook, /querySelector\('\[aria-current="page"\]'\)/);
  const settings = read("components/workspace/Settings.jsx");
  assert.match(settings, /useScrollFade\(navRef, active \+ "\|" \+ key\);/);
  const workspace = read("components/workspace/Workspace.jsx");
  assert.match(workspace, /useScrollFade\(navRef, page\);/);
  assert.match(workspace, /<nav ref=\{navRef\} aria-label="Pages">/);
});

test("ringer notice and panel use plain wording", () => {
  const jsx = read("components/workspace/Ringer.jsx");
  for (const text of [
    "Turn on the ringer to hear incoming calls.",
    "Silent: show calls without sound",
    "Notify me when this page is in the background",
  ]) {
    assert.ok(jsx.includes(text), `missing ${text}`);
  }
  for (const old of [
    "Enable the ringer so incoming offers ring out loud.",
    "Enable ringer",
    "Mute incoming ring (banner stays)",
    "Desktop notification when the tab is in the background",
  ]) {
    assert.equal(jsx.includes(old), false, `old wording still present: ${old}`);
  }
});

test("ringer panel enable button says Turn on", () => {
  const jsx = read("components/workspace/Ringer.jsx");
  const panel = jsx.slice(jsx.indexOf("export function RingerPanel"));
  assert.match(panel, /<button type="button" className="primary" onClick=\{ringer\.enable\}>\s*Turn on\s*<\/button>/);
});

test("phone menu is one Setup section with a plain section heading", () => {
  const page = read("components/menu/MenuPage.jsx");
  const loading = read("components/menu/PhoneMenu.jsx");
  assert.match(page, /<section className="section menu-section" aria-labelledby=\{headingId\}>/);
  assert.match(page, /<h2 id=\{headingId\}>Phone menu<\/h2>/);
  assert.equal(page.includes("menu-title"), false);
  assert.equal(loading.includes('className="menu-title"'), false);
  const css = read("components/menu/menu.css");
  assert.match(css, /\.cc \.menu-section \{\s*--menu-label-w: 176px; --menu-col-gap: 16px;\s*container: menu \/ inline-size;\s*\}/);
  assert.equal(css.includes("main > .menu-section"), false);
  assert.equal(css.includes("max-width: 940px"), false);
});

test("phone menu stacks caller, editor, try it, versions in DOM order", () => {
  const page = read("components/menu/MenuPage.jsx");
  const order = ["menu-caller", "menu-edit", "menu-test", "menu-versions"].map((name) =>
    page.indexOf(`menu-part ${name}`),
  );
  assert.ok(order.every((at) => at > 0), "missing menu part");
  assert.deepEqual(order, [...order].sort((a, b) => a - b));
  const css = read("components/menu/menu.css");
  assert.match(css, /@container menu \(min-width: 896px\) \{\s*\.cc \.menu-section \.menu-layout \{ display: flow-root; \}/);
  assert.match(css, /\.cc \.menu-layout \.menu-part \{ width: calc\(50% - 28px\); \}/);
  assert.match(css, /\.cc \.menu-layout > \.menu-caller,\s*\.cc \.menu-layout > \.menu-test \{ float: left; clear: left; \}/);
  assert.match(css, /\.cc \.menu-layout > \.menu-edit,\s*\.cc \.menu-layout > \.menu-versions \{ float: right; clear: right; \}/);
  assert.match(
    css,
    /\.cc \.menu-layout \.menu-part\.menu-test,\s*\.cc \.menu-layout \.menu-part\.menu-versions \{ margin-top: 30px; \}/,
  );
});

test("greeting box grows to fit its text", () => {
  const edit = read("components/menu/EditMenu.jsx");
  assert.match(edit, /const greetingRef = useRef\(null\);/);
  assert.match(edit, /el\.style\.height = el\.scrollHeight \+ "px";/);
  assert.match(edit, /ref=\{greetingRef\}/);
  const css = read("components/menu/menu.css");
  assert.match(css, /\.cc \.menu-edit-fields textarea \{ resize: none; \}/);
});

test("changing Setup section resets scroll so the section heading stays visible", () => {
  const ws = read("components/workspace/Workspace.jsx");
  assert.match(ws, /\}, \[page, title, setupSection\]\);/);
});

test("phone call band is one full-width strip: state row, who, facts, actions", () => {
  const css = read("components/workspace/workspace.css");
  const block = css.slice(css.indexOf("/* Phone width: the call band is one full-width strip."));
  assert.ok(block.length > 0, "missing phone call band block");
  assert.match(block, /@container sheet \(max-width: 560px\) \{\s*\.cc \.call-band \{\s*grid-template-columns: minmax\(0, 1fr\);\s*grid-template-areas:\s*"state"\s*"who"\s*"facts"\s*"actions";/);
  assert.match(block, /\.cc \.call-band > \.bar-state \{\s*grid-area: state;\s*display: flex;\s*align-items: center;/);
  assert.match(block, /\.cc \.call-band > \.bar-state time \{\s*margin-left: auto;/);
  assert.match(block, /\.cc \.call-band > \.bar-facts \{\s*display: grid;\s*grid-template-columns: repeat\(2, minmax\(0, 1fr\)\);/);
  assert.match(block, /\.cc \.call-band \.bar-facts > div,\s*\.cc \.call-band \.bar-facts > div:first-child,\s*\.cc \.call-band \.bar-facts > div:last-child \{\s*min-width: 0;\s*padding: 0;\s*border-left: 0;\s*\}/);
  assert.match(block, /\.cc \.call-band > \.bar-actions button \{\s*flex: 1 1 auto;\s*min-height: 44px;\s*\}/);
});

test("supervision listening bar uses the same phone-width call strip", () => {
  const css = read("components/supervision/supervision.css");
  assert.equal(css.includes("max-width: 520px"), false);
  assert.match(
    css,
    /@container sheet \(max-width: 560px\) \{\s*\.cc \.supervision-session-bar \.call-band \{\s*grid-template-columns: minmax\(0, 1fr\);\s*grid-template-areas:\s*"state"\s*"who"\s*"actions";\s*row-gap: 0;\s*column-gap: 0;\s*min-height: 0;\s*padding: 0;\s*\}/,
  );
  assert.match(css, /\.cc \.supervision-session-bar \.call-band > \.bar-state \{\s*padding: 9px var\(--gutter\);\s*\}/);
  assert.match(css, /\.cc \.supervision-session-bar \.call-band > \.bar-big \{\s*padding: 12px var\(--gutter\) 0;\s*\}/);
  assert.match(css, /\.cc \.supervision-session-bar \.call-band > \.bar-actions \{\s*padding: 14px var\(--gutter\);\s*\}/);
});

test("call band keeps a 220px name column with one-line ellipsis and hides facts in order", () => {
  const css = read("components/workspace/workspace.css");
  assert.match(
    css,
    /\.cc \.call-band \{\s*display: grid;\s*grid-template-columns: 148px minmax\(220px, 1fr\) auto auto;/,
  );
  assert.match(css, /\.cc \.bar-big h2 \{[\s\S]*?white-space: nowrap;\s*overflow: hidden;\s*text-overflow: ellipsis;\s*\}/);
  assert.match(css, /\.cc \.bar-reason \{[\s\S]*?white-space: nowrap;\s*overflow: hidden;\s*text-overflow: ellipsis;\s*\}/);
  assert.match(css, /\.cc \.bar-who strong \{[\s\S]*?white-space: nowrap;\s*overflow: hidden;\s*text-overflow: ellipsis;\s*\}/);
  assert.match(
    css,
    /@container sheet \(max-width: 1000px\) \{\s*\.cc \.call-band \{\s*grid-template-columns: 148px minmax\(220px, 1fr\) auto;/,
  );
  const fit = read("components/workspace/band-fit.mjs");
  assert.match(fit, /export const BAND_HIDE_ORDER = \["Previous calls", "Waited", "Direction", "Line"\];/);
  assert.match(fit, /export const BAND_MIN_NAME = 220;/);
  const lines = read("components/lines/lines.css");
  assert.match(
    lines,
    /\.cc \.callback-offer \.bar-facts > div:last-child dd \{\s*max-width: 12em;\s*overflow: hidden;\s*text-overflow: ellipsis;\s*white-space: nowrap;\s*\}/,
  );
});

test("recording retention is label-left with a short number box and days after it", () => {
  const jsx = read("components/workspace/Recording.jsx");
  assert.match(jsx, /<span>Keep recordings for<\/span>\s*<span className="recording-days">/);
  assert.match(jsx, /<span className="recording-days">\s*<input\s+type="number"\s+min="1"\s+max="365"\s+inputMode="numeric"/);
  assert.match(jsx, /<span>days<\/span>\s*<\/span>/);
  assert.equal(jsx.includes("Transcript engine"), false);
  const css = read("components/workspace/workspace.css");
  assert.match(
    css,
    /\.cc \.recording-settings \.recording-days \{\s*display: flex;\s*grid-column: 2;\s*grid-row: 1;\s*align-items: center;\s*gap: 8px;/,
  );
  assert.match(css, /\.cc \.recording-settings \.recording-days input \{\s*flex: 0 0 auto;\s*width: 5\.5em;\s*min-width: 72px;/);
  assert.match(css, /@container sheet \(max-width: 560px\) \{[\s\S]*?\.cc \.recording-settings \.recording-days \{\s*grid-column: 1;\s*grid-row: auto;\s*\}/);
});
