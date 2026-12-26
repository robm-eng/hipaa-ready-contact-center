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
const CallBar = loadFile(
  path.join(root, "components/workspace/CallBar.jsx"),
).default;
const Interaction = loadFile(
  path.join(root, "components/workspace/Interaction.jsx"),
);
const { buildRecord } = require(path.join(
  root,
  "components/transfers/record.mjs",
));
const { OUTCOMES } = require(path.join(
  root,
  "components/workspace/model.mjs",
));
const { buildScene, STAFF, LINES, presenceAt } = require(path.join(
  root,
  "tests/helpers/transfer-fixtures.mjs",
));

const NOW = Date.parse("2026-12-24T12:00:00.000Z");

function recordOf(sceneId, extra = {}) {
  const built = buildScene(sceneId, NOW);
  return buildRecord({
    call: built.call,
    staff: STAFF,
    lines: LINES,
    presence: presenceAt(NOW),
    viewerId: built.viewerId,
    now: NOW,
    panel: built.panel,
    ...extra,
  });
}

function renderScreen(record, props = {}) {
  return renderToStaticMarkup(
    React.createElement(TransferScreen, {
      record,
      onAction: () => {},
      ...props,
    }),
  );
}

function renderPlainBar(record, props = {}) {
  return renderToStaticMarkup(
    React.createElement(CallBar, {
      bar: record.bar,
      facts: record.big,
      seed: record.caller?.phone || record.caller?.name || "call",
      panel: null,
      muted: false,
      held: false,
      privateTalk: record.privateTalk,
      take: record.take,
      onToggleMute: () => {},
      onToggleHold: () => {},
      onPanel: () => {},
      onAction: () => {},
      ...props,
    }),
  );
}

function buttonNames(markup) {
  return [...markup.matchAll(/<button\b[^>]*>([\s\S]*?)<\/button>/g)].map((m) =>
    m[1]
      .replace(/<[^>]+>/g, "")
      .replace(/\s+/g, " ")
      .trim(),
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

function outcomeLabels(markup) {
  const fieldset =
    markup.match(/<fieldset class="outcomes">([\s\S]*?)<\/fieldset>/)?.[1] ?? "";
  return [...fieldset.matchAll(/<label class="pick">[\s\S]*?<span>([^<]+)<\/span><\/label>/g)].map(
    (m) => m[1],
  );
}

test("gate screen draws the shared CallBar with connecting copy and no confirm button", () => {
  const record = recordOf("gate");
  assert.equal(record.screen, "gate");
  const html = renderScreen(record);
  assert.match(html, /class="callbar live hero"/);
  assert.match(text(html), /Connecting you to Jordan/);
  assert.doesNotMatch(text(html), /Confirm live/i);
  assert.doesNotMatch(html, /gate-card|gate-copy/);
  assert.equal(buttonNames(html).includes("Confirm live"), false);
  assert.deepEqual(buttonNames(html), [
    "Mute",
    "Hold",
    "Keypad",
    "Transfer",
    "Hang up",
  ]);

  const barHtml = renderPlainBar(record);
  assert.ok(
    html.includes(barHtml),
    "TransferScreen must render the workspace CallBar from the plain bar description",
  );
  assert.equal((html.match(/class="callbar /g) || []).length, 1);

  const reported = recordOf("gate", {
    phone: { gateMessage: "You are live with the caller", screenMessage: "You are live with the caller", gateV: 3 },
  });
  assert.equal(reported.gate.v, 3);
  const reportedHtml = renderScreen(reported);
  assert.match(text(reportedHtml), /You are live with the caller/);
  assert.doesNotMatch(text(reportedHtml), /Connecting you to Jordan/);
  assert.deepEqual(buttonNames(reportedHtml), [
    "Mute",
    "Hold",
    "Keypad",
    "Transfer",
    "Hang up",
  ]);
  const keysHtml = renderScreen(reported, { panel: "keys", onPanel: () => {} });
  assert.match(keysHtml, /class="bar-panel keys"/);
});

test("transfer live and panel screens let CallBar draw the bar, facts and buttons", () => {
  const live = recordOf("live");
  const html = renderScreen(live);
  assert.match(html, /class="callbar live hero"/);
  assert.ok(html.includes(renderPlainBar(live)));
  assert.match(html, /<div class="bar-big"><h2>Jordan Alvarez<\/h2>/);
  assert.match(html, /<dt>Phone<\/dt><dd>\+1 \(415\) 555-0181<\/dd>/);
  assert.match(html, /<dt>Previous calls<\/dt><dd>4<\/dd>/);
  assert.match(text(html), /You are live with the caller/);

  const picker = recordOf("picker");
  const pickerHtml = renderScreen(picker, { panel: "transfer", onPanel: () => {} });
  assert.match(pickerHtml, /class="callbar live"/);
  assert.doesNotMatch(pickerHtml, /class="callbar live hero"/);
  assert.doesNotMatch(pickerHtml, /class="bar-big"/);
  assert.match(pickerHtml, /class="bar-panel transfer"/);
  assert.match(pickerHtml, /Find a person or line/);
  assert.equal((pickerHtml.match(/class="callbar /g) || []).length, 1);
  assert.deepEqual(buttonNames(pickerHtml).slice(0, 5), [
    "Mute",
    "Hold",
    "Keypad",
    "Transfer",
    "Hang up",
  ]);

  const keysHtml = renderScreen(live, { panel: "keys", onPanel: () => {} });
  assert.match(keysHtml, /class="bar-panel keys"/);
  assert.match(keysHtml, /aria-label="Digits typed"/);
  assert.match(text(keysHtml), /Typed None/);
  assert.ok(buttonNames(keysHtml).includes("1"));
  assert.ok(buttonNames(keysHtml).includes("#"));
});

test("plain CallBar maps every transfer state and action from the record", () => {
  const offer = recordOf("offer");
  const offerHtml = renderScreen(offer);
  assert.match(offerHtml, /class="callbar ringing hero"/);
  assert.match(text(offerHtml), /Transfer from Maya Chen/);
  assert.deepEqual(buttonNames(offerHtml), ["Answer", "Decline"]);
  assert.match(offerHtml, /class="bar-big"/);

  const talk = recordOf("private-talk");
  const talkHtml = renderScreen(talk);
  assert.match(talkHtml, /class="callbar held hero"/);
  assert.match(text(talkHtml), /Private talk with Luis Ortega/);
  assert.match(text(talkHtml), /Jordan can’t hear you/);
  assert.deepEqual(buttonNames(talkHtml), [
    "Mute",
    "Bring Jordan in",
    "Send to Luis",
    "Go back to Jordan",
  ]);

  const take = recordOf("take-caller");
  assert.deepEqual(buttonNames(renderScreen(take)), ["Take the caller"]);
  assert.match(text(renderScreen(take)), /Maya Chen’s screen dropped/);

  const lost = recordOf("owner-lost");
  assert.deepEqual(buttonNames(renderScreen(lost)), ["Back"]);

  const dialing = recordOf("outside-dialing");
  assert.match(renderScreen(dialing), /class="callbar held hero"/);
  assert.match(text(renderScreen(dialing)), /Calling \+1 \(415\) 555-0142/);
  assert.match(text(renderScreen(dialing)), /Jordan is on hold/);
  assert.deepEqual(buttonNames(renderScreen(dialing)), ["Cancel"]);

  const joining = recordOf("joining");
  assert.deepEqual(buttonNames(renderScreen(joining)), ["Leave"]);

  const waiting = recordOf("gate", { viewerId: "agt_maya" });
  assert.equal(waiting.screen, "waiting");
  assert.match(text(renderScreen(waiting)), /Handing over to Luis Ortega/);
  assert.match(text(renderScreen(waiting)), /Jordan hears them after they confirm/);
  assert.deepEqual(buttonNames(renderScreen(waiting)), []);

  const colleague = renderScreen(recordOf("three-way", { viewerId: "agt_luis" }));
  assert.deepEqual(buttonNames(colleague), ["Mute", "Leave"]);
  assert.match(colleague, /aria-keyshortcuts="M"/);

  const mutedHeld = renderPlainBar(liveRecord(), { muted: true, held: true });
  assert.match(mutedHeld, /Connected, muted/);
  assert.ok(buttonNames(mutedHeld).includes("Unmute"));
  assert.ok(buttonNames(mutedHeld).includes("Resume"));
  assert.match(mutedHeld, /aria-pressed="true"/);

  const outsidePanel = renderScreen(liveRecord(), {
    panel: "outside",
    onPanel: () => {},
  });
  assert.match(outsidePanel, /class="bar-panel transfer"/);
  assert.match(outsidePanel, /Outside number/);
  assert.match(outsidePanel, /Voicemail may answer/);
  assert.match(outsidePanel, /aria-expanded="true"/);
});

test("outside and callback boxes share the dial reader messages and have no dialpad", () => {
  const outside = renderScreen(liveRecord(), {
    panel: "outside",
    onPanel: () => {},
    initialOutside: "(415) 555-0142",
  });
  assert.match(outside, /<label class="dial-label" for="outside-number">Outside number<\/label>/);
  assert.match(outside, /aria-label="Outside number"/);
  assert.match(text(outside), /Will transfer to \+1 \(415\) 555-0142/);
  assert.doesNotMatch(outside, /Dialpad/);

  const outsideSip = renderScreen(liveRecord(), {
    panel: "outside",
    onPanel: () => {},
    initialOutside: "sip:desk@example.com",
  });
  assert.doesNotMatch(text(outsideSip), /Will transfer to/);
  assert.match(text(outsideSip), /Only phone numbers can be used here/);

  const callback = renderToStaticMarkup(
    React.createElement(Interaction.NumberBox, {
      id: "callback-number",
      label: "Callback number",
      value: "(415) 555-0182",
      intent: "callback",
      phoneOnly: true,
    }),
  );
  assert.match(callback, /<label class="dial-label" for="callback-number">Callback number<\/label>/);
  assert.match(callback, /aria-label="Callback number"/);
  assert.match(text(callback), /Will call back \+1 \(415\) 555-0182/);
  assert.doesNotMatch(callback, /Dialpad/);

  const callbackSip = renderToStaticMarkup(
    React.createElement(Interaction.NumberBox, {
      id: "callback-number",
      label: "Callback number",
      value: "sip:desk@example.com",
      intent: "callback",
      phoneOnly: true,
    }),
  );
  assert.doesNotMatch(text(callbackSip), /Will call back/);
  assert.match(text(callbackSip), /Only phone numbers can be used here/);
});

function liveRecord() {
  return recordOf("live");
}

test("wrap-up shows saved draft notes, the chosen outcome and a Dismiss button after a failed save", () => {
  const wrap = recordOf("wrap-up");
  const html = renderScreen(wrap, {
    draft: { notes: "Fictional follow-up", outcome: "Follow-up needed" },
    error: "That didn’t work. Try again.",
  });
  assert.match(html, />Fictional follow-up<\/textarea>/);
  assert.match(text(html), /That didn’t work\. Try again\./);
  assert.ok(buttonNames(html).includes("Dismiss"));
  assert.match(
    html,
    /<input[^>]*checked=""[^>]*\/><span>Follow-up needed<\/span>/,
  );
});

test("wrap-up reuses the workspace form with the preset first and all shared outcomes", () => {
  const wrap = recordOf("wrap-up");
  const html = renderScreen(wrap);
  assert.match(html, /<form class="notes">/);
  assert.match(html, /<textarea rows="4"/);
  assert.match(text(html), /Saved as you type\. Leave out sensitive details\./);
  assert.deepEqual(outcomeLabels(html), ["Passed to Luis Ortega", ...OUTCOMES]);
  const fieldset =
    html.match(/<fieldset class="outcomes">([\s\S]*?)<\/fieldset>/)?.[1] ?? "";
  assert.match(fieldset, /required=""/);
  assert.match(fieldset, /<input[^>]*checked=""/);
  assert.match(html, /<button class="primary">Finish wrap-up<\/button>/);
  assert.doesNotMatch(html, /class="notes wrap-form"/);

  const empty = recordOf("wrap-not-recorded");
  const emptyHtml = renderScreen(empty);
  assert.match(emptyHtml, /<form class="notes">/);
  assert.deepEqual(outcomeLabels(emptyHtml), OUTCOMES);
  assert.match(
    emptyHtml,
    /<button class="primary" disabled="">Finish wrap-up<\/button>/,
  );

  const base = {
    stage: {
      id: "call-1",
      queue_id: "q_intake",
      caller_number: "+14155550181",
      reason: "Synthetic reason",
    },
    call: undefined,
    wrap: { id: "call-1" },
    s: { contacts: [], calls: [], callbacks: [], queues: [] },
    post: async () => true,
    disabled: false,
    pending: false,
  };
  const liveHtml = renderToStaticMarkup(
    React.createElement(Interaction.Interaction, {
      d: base,
      draft: { notes: "Fictional note", outcome: "Resolved" },
      edit: () => {},
      clear: () => {},
      cancelDraft: () => {},
    }),
  );
  assert.match(liveHtml, /<form class="notes">/);
  assert.deepEqual(outcomeLabels(liveHtml), OUTCOMES);
  assert.match(
    liveHtml,
    /<button class="primary">Finish wrap-up<\/button>/,
  );

  const callHtml = renderToStaticMarkup(
    React.createElement(Interaction.Interaction, {
      d: { ...base, wrap: undefined, call: base.stage },
      draft: { notes: "", outcome: null },
      edit: () => {},
      clear: () => {},
      cancelDraft: () => {},
    }),
  );
  assert.match(callHtml, /<form class="notes">/);
  assert.match(callHtml, /<textarea rows="8"/);
  assert.doesNotMatch(callHtml, /class="outcomes"/);
});

test("TransferScreen keeps only transfer-specific pieces and reuses workspace modules", () => {
  const source = readFileSync(
    path.join(root, "components/transfers/TransferScreen.jsx"),
    "utf8",
  );
  assert.match(source, /from "\.\.\/workspace\/CallBar"/);
  assert.match(source, /from "\.\.\/workspace\/Interaction"/);
  assert.match(source, /from "\.\.\/workspace\/Kit"/);
  for (const local of [
    "function KeypadPanel",
    "function NotesBlock",
    "function ReasonBlock",
    "function WrapForm",
  ]) {
    assert.equal(source.includes(local), false, `${local} moved to the shared modules`);
  }
  for (const duplicate of ["Icon", "Timer", "Keys"]) {
    assert.equal(
      new RegExp(`\\b${duplicate}\\b`).test(source),
      false,
      `TransferScreen must not duplicate ${duplicate}`,
    );
  }
  assert.doesNotMatch(source, /className="callbar/);
  assert.doesNotMatch(source, /bar-row|bar-big|bar-panel|bar-actions/);
});

test("transfer mute stays local to this viewer when the browser phone is off", () => {
  const workspace = readFileSync(
    path.join(root, "components/workspace/Workspace.jsx"),
    "utf8",
  );
  assert.match(workspace, /setTransferMuted\(/);
  assert.doesNotMatch(workspace, /transferCall\.muted\s*\?\s*"unmute"\s*:\s*"mute"/);
  assert.match(workspace, /muted: transferIsMuted/);
  assert.match(workspace, /muted=\{transferIsMuted\}/);
});
