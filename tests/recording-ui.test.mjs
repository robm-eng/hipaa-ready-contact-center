import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const swc = require("next/dist/build/swc");
const React = require("react");
const { renderToStaticMarkup } = require("react-dom/server");
const jsxRuntime = require("react/jsx-runtime");

function compile(relPath) {
  const file = path.join(root, relPath);
  const source = require("node:fs").readFileSync(file, "utf8");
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

function evaluate(relPath, deps = {}) {
  const code = compile(relPath);
  const module = { exports: {} };
  const localRequire = (id) => {
    if (Object.prototype.hasOwnProperty.call(deps, id)) return deps[id];
    if (id === "react") return React;
    if (id === "react/jsx-runtime") return jsxRuntime;
    throw new Error("unexpected import " + id + " from " + relPath);
  };
  new Function("require", "module", "exports", code)(
    localRequire,
    module,
    module.exports,
  );
  return module.exports;
}

const Kit = {
  Box: ({ title, children }) =>
    React.createElement("section", null, React.createElement("h2", null, title), children),
  State: ({ tone = "", children }) =>
    React.createElement("span", { className: "state " + tone }, children),
};
const { hasPermission, viewerPermissions } = await import("../lib/access.mjs");
const Dialog = evaluate("components/menu/Dialog.jsx", {
  react: React,
  "react-dom": require("react-dom"),
});
const Recording = evaluate("components/workspace/Recording.jsx", {
  react: React,
  "./useDesk": { request: async () => ({}) },
  "./Kit": Kit,
  "../../lib/access.mjs": { hasPermission, viewerPermissions },
  "../menu/Dialog": Dialog,
});

function text(markup) {
  return markup
    .replace(/<[^>]+>/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&#x27;|&apos;/g, "'")
    .replace(/\s+/g, " ")
    .trim();
}

function assertNoParagraphNesting(markup) {
  const voids = new Set(["area", "base", "br", "col", "embed", "hr", "img", "input", "link", "meta", "param", "source", "track", "wbr"]);
  const stack = [];
  for (const match of markup.matchAll(/<(\/?)([a-zA-Z][\w-]*)(?:\s[^>]*)?(\/?)>/g)) {
    const [, closing, rawName, selfClosing] = match;
    const name = rawName.toLowerCase();
    if (closing) {
      for (let i = stack.length - 1; i >= 0; i -= 1) {
        if (stack[i] === name) {
          stack.length = i;
          break;
        }
      }
      continue;
    }
    if (name === "p" || name === "ol") {
      assert.equal(stack.includes("p"), false, `<${name}> must not sit inside a <p>`);
    }
    if (!selfClosing && !voids.has(name)) stack.push(name);
  }
}

test("workspace screens include recording settings, call status and history player", async () => {
  const component = await readFile("components/workspace/Recording.jsx", "utf8");
  const settings = await readFile("components/workspace/Settings.jsx", "utf8");
  const operations = await readFile("components/workspace/Operations.jsx", "utf8");
  const callbar = await readFile("components/workspace/CallBar.jsx", "utf8");

  assert.match(settings, /RecordingSettings/);
  assert.match(operations, /RecordingHistory/);
  assert.match(callbar, /RecordingStatus/);
  assert.match(callbar, /<RecordingStatus[^>]*\bcall=\{c\}/);
  assert.match(component, /\/api\/recordings\/settings/);
  assert.match(component, /Record calls/);
  assert.match(component, /Caller notice wording/);
  assert.match(component, /Make transcripts/);
  // The transcript engine row is hidden from staff (installer CLI sets it);
  // retention is label-left with a short number box and "days" after it.
  assert.doesNotMatch(component, /Transcript engine/);
  assert.match(component, /<span>Keep recordings for<\/span>\s*<span className="recording-days">/);
  assert.doesNotMatch(component, /Keep recordings for days/);
  assert.match(component, /Recording isn't set up on this system yet\. Tell \{tell\}\./);
  assert.doesNotMatch(component, /CC_RECORDING_BUCKET|CC_RECORDING_REGION|CC_RECORDING_ENDPOINT|TELNYX_API_KEY/);
  assert.match(component, /The phone system did not accept the change\./);
  assert.doesNotMatch(component, /Telnyx did not accept the change/);
  assert.match(settings, /<RecordingSettings d=\{d\} contact=\{phoneSystem\.contact\}/);
  assert.match(component, /\/api\/recordings\/pause/);
  assert.match(component, /\/playback/);
  assert.match(component, /Show transcript/);
  assert.match(component, /Delete recording/);
  // Access follows permission names, never hard-coded role names.
  assert.match(component, /hasPermission\(permissions, "recording:manage"\)/);
  assert.equal(component.includes('viewer?.role === "admin"'), false);
  // Never claim browser call audio; recording status comes from server state.
  assert.equal(component.includes("getUserMedia"), false);
});

test("live recording status reads the call and uses plain accepted-state words", () => {
  const status = (recording) =>
    renderToStaticMarkup(
      React.createElement(Recording.RecordingStatus, {
        call: { id: "call-1", recording },
      }),
    );
  const started = status({ status: "starting", staff_paused: false, hold_paused: false });
  assert.match(text(started), /Starting recording/);
  assert.doesNotMatch(text(started), /\bRecording\b(?!$)/);
  assert.match(started, /Pause recording/);
  assert.match(started, /aria-pressed="false"/);
  assert.doesNotMatch(started, /<button[^>]*disabled/);

  const live = status({ status: "on", staff_paused: false, hold_paused: false });
  assert.match(text(live), /\bRecording\b/);
  assert.match(live, /Pause recording/);

  const held = status({ status: "paused", staff_paused: false, hold_paused: true });
  assert.match(text(held), /Paused on hold/);
  assert.match(held, /Pause recording/);

  const pausing = status({ status: "on", staff_paused: true, hold_paused: false, wanted: true });
  assert.match(text(pausing), /\bRecording\b/);
  assert.match(pausing, /Pausing/);
  assert.doesNotMatch(pausing, /Resume recording/);
  assert.match(pausing, /<button[^>]*disabled/);
  assert.match(pausing, /aria-pressed="false"/);

  const paused = status({ status: "paused", staff_paused: true, hold_paused: false, wanted: true });
  assert.match(text(paused), /\bPaused\b/);
  assert.doesNotMatch(text(paused), /on hold/);
  assert.match(paused, /Resume recording/);

  const resuming = status({ status: "paused", staff_paused: false, hold_paused: false, wanted: false });
  assert.match(text(resuming), /\bPaused\b/);
  assert.match(resuming, /Resuming/);
  assert.doesNotMatch(resuming, /Resume recording/);
  assert.match(resuming, /<button[^>]*disabled/);

  const both = status({ status: "paused", staff_paused: true, hold_paused: true, wanted: true });
  assert.match(text(both), /\bPaused\b/);
  assert.doesNotMatch(text(both), /on hold/);
  assert.match(both, /Resume recording/);

  const stopping = status({ status: "stopping", staff_paused: false, hold_paused: false });
  assert.match(text(stopping), /Stopping recording/);
  assert.doesNotMatch(stopping, /Pause recording/);

  const ended = status({ status: "ended", staff_paused: false, hold_paused: false });
  assert.match(text(ended), /Recording ended/);
  assert.doesNotMatch(ended, /Pause recording/);

  const failed = status({ status: "failed", staff_paused: false, hold_paused: false });
  assert.match(text(failed), /Not recorded/);
  assert.doesNotMatch(failed, /Pause recording/);

  const none = status(null);
  assert.match(text(none), /Not recorded/);
  assert.doesNotMatch(none, /Pause recording/);
});

test("live status has no own fetch and never reads a recordings list from state", async () => {
  const component = await readFile("components/workspace/Recording.jsx", "utf8");
  const start = component.indexOf("export function RecordingStatus");
  const end = component.indexOf("export function RecordingHistory");
  assert.ok(start >= 0 && end > start);
  const liveStatus = component.slice(start, end);
  assert.doesNotMatch(liveStatus, /\/api\/recordings\?callId=/);
  assert.doesNotMatch(liveStatus, /state\.recordings/);
  assert.doesNotMatch(component, /state\.recordings/);
  assert.match(component, /\/api\/recordings\?callId=/);
});

test("staff recording settings hide the transcript engine and save without touching it", async () => {
  const component = await readFile("components/workspace/Recording.jsx", "utf8");
  // Replaces the old engineChoices/select assertions: the engine chooser moved
  // to `scripts/phone-system.mjs transcript-engine` for installers, so the
  // staff form must neither render it nor send transcribeEngine (the server
  // keeps the saved engine when the field is omitted).
  assert.equal("engineChoices" in Recording, false);
  assert.equal(component.includes("Transcript engine"), false);
  assert.equal(component.includes("transcribeEngine"), false);
  assert.equal(component.includes("value={engine.id}"), false);
  const saveStart = component.indexOf('const data = await request("/api/recordings/settings"');
  const saveEnd = component.indexOf("});", saveStart);
  assert.ok(saveStart >= 0 && saveEnd > saveStart);
  const payload = component.slice(saveStart, saveEnd);
  for (const key of ["recordCalls", "noticeEnabled", "noticeText", "transcriptsEnabled", "retentionDays"]) {
    assert.match(payload, new RegExp(key));
  }
  assert.equal(payload.includes("transcribeEngine"), false);
  assert.match(
    component,
    /<span>Keep recordings for<\/span>\s*<span className="recording-days">\s*<input\s+type="number"\s+min="1"\s+max="365"\s+inputMode="numeric"[\s\S]*?\/>\s*<span>days<\/span>\s*<\/span>/,
  );
});

test("history player loads nothing until pressed, shows line times and valid markup", () => {
  const recording = {
    id: "rec_1",
    status: "completed",
    duration_seconds: 77,
    failure_reason: null,
    playable: true,
    transcript_available: true,
    transcript_status: "ready",
  };
  const transcript = {
    version: 1,
    engine: "deepgram/nova-3-medical",
    seconds: 77,
    turns: [
      { start: 42.4, end: 45, speaker: "caller", text: "I need a refill." },
      { start: 67.9, end: 70, speaker: "staff", text: "I can help with that." },
    ],
  };
  const markup = renderToStaticMarkup(
    React.createElement(Recording.RecordingHistoryBody, {
      recording,
      transcript,
      caller: "Jordan Alvarez",
      canDelete: true,
      busy: false,
      error: "",
      onShowTranscript: () => {},
      onDelete: () => {},
    }),
  );
  assert.match(markup, /<audio[^>]*preload="none"/);
  assert.doesNotMatch(markup, /preload="metadata"/);
  assert.match(markup, /\/api\/recordings\/rec_1\/playback/);
  assert.match(text(markup), /1:17/);
  assert.doesNotMatch(text(markup), /77s\b/);
  assert.match(text(markup), /0:42/);
  assert.match(text(markup), /1:07/);
  assert.match(markup, /Pause|Play from|transcript-line/);
  assert.match(text(markup), /Jordan Alvarez/);
  assert.match(text(markup), /Staff/);
  assert.equal(text(markup).includes("Caller:"), false);
  assert.equal(text(markup).includes("Staff:"), false);
  assert.equal(text(markup).includes("Jordan Alvarez:"), false);
  assert.match(markup, /Delete recording/);
  assertNoParagraphNesting(markup);
  const unnamed = renderToStaticMarkup(
    React.createElement(Recording.RecordingHistoryBody, {
      recording,
      transcript,
      caller: "Unknown caller",
      canDelete: false,
      busy: false,
      error: "",
      onShowTranscript: () => {},
      onDelete: () => {},
    }),
  );
  assert.match(text(unnamed), /Caller/);
  assert.equal(text(unnamed).includes("Unknown caller"), false);
  assert.equal(Recording.transcriptSpeaker("caller", "Jordan Alvarez"), "Jordan Alvarez");
  assert.equal(Recording.transcriptSpeaker("caller", ""), "Caller");
  assert.equal(Recording.transcriptSpeaker("staff", "Jordan Alvarez"), "Staff");
  assert.equal(Recording.formatClock(42), "0:42");
  assert.equal(Recording.formatClock(75.9), "1:15");
  assert.equal(Recording.formatClock(3661), "1:01:01");

  const failedMarkup = renderToStaticMarkup(
    React.createElement(Recording.RecordingHistoryBody, {
      recording: { ...recording, status: "failed", playable: false, transcript_available: false, failure_reason: "The upload was refused." },
      transcript: null,
      canDelete: true,
      busy: false,
      error: "",
      onShowTranscript: () => {},
      onDelete: () => {},
    }),
  );
  assert.match(text(failedMarkup), /Not recorded/);
  assert.match(text(failedMarkup), /The upload was refused\./);
  assertNoParagraphNesting(failedMarkup);
});

test("call history passes the caller's name to the recording transcript", async () => {
  const operations = await readFile("components/workspace/Operations.jsx", "utf8");
  const component = await readFile("components/workspace/Recording.jsx", "utf8");
  assert.match(operations, /<RecordingHistory d=\{d\} callId=\{c\.id\} caller=\{callerName\(c\)\} \/>/);
  assert.equal(component.includes("duration_seconds}s"), false);
  assert.equal(component.includes('"Caller" : "Staff"}:'), false);
});

test("transcript is a ruled two-column list with time and speaker left and words right", () => {
  const recording = {
    id: "rec_2",
    status: "completed",
    duration_seconds: 77,
    failure_reason: null,
    playable: true,
    transcript_available: true,
    transcript_status: "ready",
  };
  const transcript = {
    version: 1,
    engine: "deepgram/nova-3-medical",
    seconds: 77,
    turns: [
      { start: 42.4, end: 45, speaker: "caller", text: "I need a refill." },
      { start: 67.9, end: 70, speaker: "staff", text: "I can help with that." },
    ],
  };
  const markup = renderToStaticMarkup(
    React.createElement(Recording.RecordingHistoryBody, {
      recording,
      transcript,
      caller: "Jordan Alvarez",
      canDelete: true,
      busy: false,
      error: "",
      onShowTranscript: () => {},
      onDelete: () => {},
    }),
  );
  assert.match(
    markup,
    /<span class="transcript-who"><span class="transcript-time">0:42<\/span><strong>Jordan Alvarez<\/strong><\/span><span class="transcript-text">I need a refill\.<\/span>/,
  );
  assert.match(
    markup,
    /<span class="transcript-who"><span class="transcript-time">1:07<\/span><strong>Staff<\/strong><\/span><span class="transcript-text">I can help with that\.<\/span>/,
  );
  assert.equal((markup.match(/class="transcript-who"/g) || []).length, 2);
  assert.equal((markup.match(/class="transcript-text"/g) || []).length, 2);
});

test("delete opens a confirm dialog instead of the browser prompt", async () => {
  const component = await readFile("components/workspace/Recording.jsx", "utf8");
  assert.doesNotMatch(component, /confirm\("Delete this recording/);
  assert.match(component, /<DeleteRecordingDialog/);
  const plain = renderToStaticMarkup(
    React.createElement(Recording.DeleteRecordingDialog, {
      busy: false,
      error: "",
      onCancel: () => {},
      onConfirm: () => {},
    }),
  );
  assert.match(plain, /role="dialog"/);
  assert.match(plain, /aria-modal="true"/);
  assert.match(text(plain), /Delete recording\?/);
  assert.match(text(plain), /Delete this recording and its transcript for good\?/);
  assert.match(plain, /<h2[^>]*>Delete recording\?<\/h2>/);
  assert.match(plain, />Cancel<\/button>/);
  assert.match(plain, /class="danger"[^>]*>Delete recording<\/button>/);
  assertNoParagraphNesting(plain);

  const busy = renderToStaticMarkup(
    React.createElement(Recording.DeleteRecordingDialog, {
      busy: true,
      error: "",
      onCancel: () => {},
      onConfirm: () => {},
    }),
  );
  assert.match(text(busy), /Deleting…/);
  assert.match(busy, /<button[^>]*disabled=""[^>]*>Cancel<\/button>/);
  assert.match(busy, /<button[^>]*disabled=""[^>]*>Deleting…<\/button>/);

  const failed = renderToStaticMarkup(
    React.createElement(Recording.DeleteRecordingDialog, {
      busy: false,
      error: "Recording could not be deleted.",
      onCancel: () => {},
      onConfirm: () => {},
    }),
  );
  assert.match(failed, /role="alert"[^>]*>Recording could not be deleted\.<\/p>/);
  assertNoParagraphNesting(failed);
});

test("clicking a transcript line seeks the player to that time and starts it", () => {
  const audio = {
    currentTime: 0,
    played: 0,
    play() {
      this.played += 1;
      return Promise.resolve();
    },
  };
  Recording.playFromTurn(audio, 42.4);
  assert.equal(audio.currentTime, 42.4);
  assert.equal(audio.played, 1);
  Recording.playFromTurn(audio, -5);
  assert.equal(audio.currentTime, 0);
  assert.doesNotThrow(() => Recording.playFromTurn(null, 12));
  assert.doesNotThrow(() =>
    Recording.playFromTurn(
      { currentTime: 0, play: () => Promise.reject(new Error("blocked")) },
      3,
    ),
  );
});
