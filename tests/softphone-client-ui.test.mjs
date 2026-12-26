import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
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

function evaluate(relPath, deps = {}) {
  const code = compile(relPath);
  const module = { exports: {} };
  const localRequire = (id) => {
    if (Object.prototype.hasOwnProperty.call(deps, id)) return deps[id];
    if (id === "react") return React;
    if (id === "react/jsx-runtime") return jsxRuntime;
    if (id.startsWith(".")) {
      const target = path.resolve(path.dirname(path.join(root, relPath)), id);
      if (target.endsWith(".mjs")) return require(target);
    }
    throw new Error("unexpected import " + id + " from " + relPath);
  };
  new Function("require", "module", "exports", code)(
    localRequire,
    module,
    module.exports,
  );
  return module.exports;
}

const Kit = evaluate("components/workspace/Kit.jsx", {
  react: React,
  "./model.mjs": require(path.join(root, "components/workspace/model.mjs")),
});

function mockPhone(overrides = {}) {
  return {
    status: "idle",
    ready: false,
    mic: "prompt",
    busy: false,
    error: "",
    notice: "",
    devices: { microphones: [], speakers: [] },
    muted: false,
    selectedMic: "",
    selectedSpeaker: "",
    callId: null,
    relayState: { caller: "waiting", mode: "none", peers: [] },
    level: 0,
    stats: { rttMs: null, bufferMs: 0, lost: 0 },
    activate: () => {},
    takeOver: () => {},
    connect: () => {},
    disconnect: () => {},
    setMuted: () => {},
    chooseMic: () => {},
    chooseSpeaker: () => {},
    ...overrides,
  };
}

let hookPhone = mockPhone();
const Softphone = evaluate("components/workspace/Softphone.jsx", {
  react: React,
  "./Kit": Kit,
  "./Softphone.css": {},
  "./SoftphoneHook": {
    useSoftphone: () => hookPhone,
    INITIAL_PHONE: hookPhone,
  },
});

function html(component, props) {
  return renderToStaticMarkup(React.createElement(component, props));
}
function renderPanel(overrides) {
  return html(Softphone.SoftphonePanel, { phone: mockPhone(overrides) });
}
function buttonNames(markup) {
  return [...markup.matchAll(/<button\b[^>]*>([\s\S]*?)<\/button>/g)].map((m) =>
    m[1].replace(/<[^>]+>/g, "").replace(/\s+/g, " ").trim(),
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

const v1HiddenButtons = ["Mute", "Unmute", "Hold", "Resume", "Keypad", "Transfer", "Call back", "Start callback"];

test("each phone state shows plain words and only the one action it needs", () => {
  const idle = renderPanel({ status: "idle", mic: "prompt" });
  assert.deepEqual(buttonNames(idle), ["Start phone"]);
  assert.match(text(idle), /browser will ask to use your microphone/i);
  assert.match(text(idle), /Phone off/);

  const ready = renderPanel({
    status: "ready",
    mic: "granted",
    devices: {
      microphones: [{ id: "mic-1", label: "Built-in microphone" }],
      speakers: [{ id: "spk-1", label: "Built-in speaker" }],
    },
  });
  assert.deepEqual(buttonNames(ready), []);
  assert.match(text(ready), /Ready for calls/);

  const blocked = renderPanel({
    status: "mic-blocked",
    mic: "denied",
    error:
      "Microphone access is blocked. Allow the microphone in your browser's site settings, then try again.",
  });
  assert.deepEqual(buttonNames(blocked), ["Try again"]);
  assert.match(text(blocked), /Allow the microphone in your browser's site settings, then try again/);
  assert.match(blocked, /role="alert"/);
  assert.match(text(blocked), /Microphone blocked/);

  const blockedDefault = renderPanel({ status: "mic-blocked", mic: "denied" });
  assert.match(text(blockedDefault), /Allow the microphone in your browser's site settings/);

  const noMic = renderPanel({ status: "no-mic", mic: "none" });
  assert.deepEqual(buttonNames(noMic), ["Try again"]);
  assert.match(text(noMic), /No microphone found/);
  assert.match(text(noMic), /Connect a headset or microphone, then click Try again/);

  const connecting = renderPanel({ status: "connecting", mic: "granted" });
  assert.deepEqual(buttonNames(connecting), []);
  assert.match(text(connecting), /Connecting/);

  const connected = renderPanel({
    status: "connected",
    mic: "granted",
    stats: { rttMs: 84.4, bufferMs: 60, lost: 2 },
  });
  assert.deepEqual(buttonNames(connected), []);
  assert.match(text(connected), /Connected/);
  assert.match(text(connected), /Sound is on both ways/);
  assert.match(text(connected), /Delay 84 ms/);
  assert.match(text(connected), /Buffer 60 ms/);
  assert.match(text(connected), /Lost 2/);

  const reconnecting = renderPanel({
    status: "reconnecting",
    mic: "granted",
    stats: { rttMs: null, bufferMs: 0, lost: 0 },
  });
  assert.deepEqual(buttonNames(reconnecting), []);
  assert.match(text(reconnecting), /Reconnecting now/);
  assert.match(text(reconnecting), /Stay on this page/);
  assert.match(text(reconnecting), /Delay —/);

  const other = renderPanel({ status: "other-tab", mic: "granted" });
  assert.deepEqual(buttonNames(other), ["Use it here"]);
  assert.match(text(other), /Your phone is open in another tab/);
  assert.match(text(other), /Use it here/);
});

test("a live call after reload shows one Return to call action with no error and no settings", () => {
  const returning = renderPanel({
    status: "return",
    mic: "prompt",
    devices: {
      microphones: [{ id: "mic-1", label: "Desk mic" }],
      speakers: [{ id: "spk-1", label: "Desk speaker" }],
    },
  });
  assert.deepEqual(buttonNames(returning), ["Return to call"]);
  assert.match(text(returning), /Return to call/);
  assert.match(text(returning), /You are still on a call/);
  assert.match(text(returning), /Choose Return to call to get back in/);
  assert.equal(returning.includes('role="alert"'), false);
  assert.equal(returning.includes("<select"), false);
  assert.equal(returning.includes('role="meter"'), false);

  const chip = html(Softphone.SoftphoneStatus, {
    phone: mockPhone({ status: "return", mic: "prompt" }),
  });
  assert.match(text(chip), /Return to call/);
  assert.equal(chip.includes("sp-chip-meter"), false);

  const v1 = renderPanel({ status: "return", mic: "granted" });
  assert.deepEqual(buttonNames(v1), ["Return to call"]);
});

test("version 1 hides mute, hold, keypad, transfer and callback buttons", () => {
  for (const status of [
    "idle",
    "ready",
    "mic-blocked",
    "no-mic",
    "connecting",
    "connected",
    "reconnecting",
    "other-tab",
  ]) {
    const markup = renderPanel({
      status,
      mic: status === "idle" || status === "mic-blocked" || status === "no-mic" ? "denied" : "granted",
      devices: {
        microphones: [{ id: "mic-1", label: "Desk mic" }],
        speakers: [{ id: "spk-1", label: "Desk speaker" }],
      },
    });
    for (const name of v1HiddenButtons) {
      assert.equal(
        buttonNames(markup).includes(name),
        false,
        `status ${status} must not show a ${name} button`,
      );
    }
    assert.equal(/data-mute| aria-pressed/.test(markup), false, `no hidden toggle in ${status}`);
  }
});

test("device choices, microphone meter and sound numbers show only when real", () => {
  const idle = renderPanel({ status: "idle", mic: "prompt" });
  assert.equal(idle.includes('<select'), false, "no device pickers before the microphone starts");
  assert.equal(idle.includes('role="meter"'), false);
  assert.equal(text(idle).includes("Delay"), false);

  const ready = renderPanel({
    status: "ready",
    mic: "granted",
    level: 0.42,
    selectedMic: "mic-1",
    selectedSpeaker: "spk-2",
    devices: {
      microphones: [
        { id: "mic-1", label: "Desk mic" },
        { id: "mic-2", label: "USB headset" },
      ],
      speakers: [
        { id: "spk-1", label: "Built-in speaker" },
        { id: "spk-2", label: "Studio speaker" },
      ],
    },
  });
  assert.match(ready, /aria-label="Microphone"/);
  assert.match(ready, /aria-label="Speaker"/);
  assert.match(text(ready), /Default microphone/);
  assert.match(text(ready), /Desk mic/);
  assert.match(text(ready), /USB headset/);
  assert.match(text(ready), /Default speaker/);
  assert.match(text(ready), /Studio speaker/);
  assert.match(ready, /role="meter"/);
  assert.match(ready, /aria-valuenow="42"/);
  assert.match(ready, /value="mic-1"/);
  assert.match(ready, /value="spk-2"/);

  const other = renderPanel({
    status: "other-tab",
    mic: "granted",
    devices: {
      microphones: [{ id: "mic-1", label: "Desk mic" }],
      speakers: [],
    },
  });
  assert.equal(other.includes("<select"), false, "another tab has the phone; keep the panel short");
  assert.equal(other.includes('role="meter"'), false);
});

test("notices and call errors are spoken plainly", () => {
  const fallback = renderPanel({
    status: "ready",
    mic: "granted",
    notice: "Your microphone was unplugged. Using the default microphone.",
  });
  assert.match(text(fallback), /Your microphone was unplugged\. Using the default microphone\./);
  assert.match(fallback, /role="status"/);

  const ended = renderPanel({
    status: "ready",
    mic: "granted",
    error: "Your session ended. Sign in again.",
  });
  assert.match(text(ended), /Your session ended\. Sign in again\./);
  assert.match(ended, /role="alert"/);
  assert.match(text(ended), /Ready for calls/);
});

test("header status is a compact clickable item", () => {
  const chip = html(Softphone.SoftphoneStatus, {
    phone: mockPhone({ status: "ready", mic: "granted", level: 0.3 }),
    onOpen: () => {},
    expanded: true,
  });
  assert.match(chip, /<button/);
  assert.match(chip, /role="meter"|sp-chip-meter/);
  assert.match(chip, /aria-expanded="true"/);
  assert.match(text(chip), /Ready/);

  const idleChip = html(Softphone.SoftphoneStatus, {
    phone: mockPhone(),
    onOpen: () => {},
    expanded: false,
  });
  assert.match(text(idleChip), /Phone off/);
  assert.equal(idleChip.includes("sp-chip-meter"), false);

  const plain = html(Softphone.SoftphoneStatus, {
    phone: mockPhone({ status: "other-tab", mic: "granted" }),
  });
  assert.equal(plain.includes("<button"), false);
  assert.match(text(plain), /Another tab/);
});

test("phone status follows the supervision mode the bar shows", () => {
  const chip = (mode) =>
    text(
      html(Softphone.SoftphoneStatus, {
        phone: mockPhone({ status: "listening", mic: "granted" }),
        supervisionMode: mode,
      }),
    );
  assert.match(chip("listen"), /Listening/);
  assert.match(chip("coach"), /Coaching/);
  assert.equal(/Listening/.test(chip("coach")), false);
  assert.match(chip("join"), /On the call/);
  assert.equal(/Listening/.test(chip("join")), false);
});

test("a failed status save shows the true status in an alert", () => {
  const { default: StatusNotice } = evaluate("components/workspace/StatusNotice.jsx", { react: React });
  const none = html(StatusNotice, { agent: { status: "Available", status_notice: null } });
  assert.equal(none, "");
  const shown = html(StatusNotice, {
    agent: {
      status: "Available",
      status_notice: {
        code: "status_save_failed",
        message: "Your status change could not be saved. Your status is still Available.",
      },
    },
  });
  assert.match(shown, /role="alert"/);
  assert.match(shown, /Your status change could not be saved\. Your status is still Available\./);
});

test("default Softphone uses the hook itself and can be opened", () => {
  hookPhone = mockPhone({ status: "ready", mic: "granted", level: 0.2 });
  const closed = html(Softphone.default, {});
  assert.match(text(closed), /Ready/);
  assert.equal(closed.includes("Phone setup"), false);

  const open = html(Softphone.default, { defaultOpen: true });
  assert.match(text(open), /Phone setup|Ready for calls/);

  const injected = html(Softphone.default, {
    phone: hookPhone,
    showPanel: false,
    onOpen: () => {},
  });
  assert.match(text(injected), /Ready/);
  assert.equal(injected.includes("Phone setup"), false);
});

test("the Availability phone-off notice shows only for an Available person with the phone off", () => {
  const { showPhoneOffNotice } = require(
    path.join(root, "components/workspace/model.mjs"),
  );
  const idle = { status: "idle", ready: false };
  assert.equal(showPhoneOffNotice({ status: "Available" }, idle, true), true);
  assert.equal(showPhoneOffNotice({ status: "Busy" }, idle, true), false);
  assert.equal(showPhoneOffNotice({ status: "Away" }, idle, true), false);
  assert.equal(showPhoneOffNotice({ status: "Available" }, idle, false), false);
  assert.equal(showPhoneOffNotice({ status: "Available" }, { status: "ready", ready: true }, true), false);
  assert.equal(showPhoneOffNotice({ status: "Available" }, { status: "starting" }, true), false);
  assert.equal(showPhoneOffNotice({ status: "Available" }, { status: "mic-blocked" }, true), false);
  assert.equal(showPhoneOffNotice({ status: "Available" }, { status: "other-tab" }, true), false);
  assert.equal(showPhoneOffNotice({ status: "Available" }, { status: "return" }, true), false);
  assert.equal(showPhoneOffNotice(null, idle, true), false);
});

test("New call offers Start phone beside a greyed Call only when the phone is off", () => {
  const Model = require(path.join(root, "components/workspace/model.mjs"));
  const CallBar = evaluate("components/workspace/CallBar.jsx", {
    react: React,
    "./Kit": Kit,
    "./Recording": { RecordingStatus: () => null },
  });
  const Interaction = evaluate("components/workspace/Interaction.jsx", {
    react: React,
    "./Kit": Kit,
    "./CallBar": CallBar,
    "./model.mjs": Model,
    "../../lib/phone.mjs": require(path.join(root, "lib/phone.mjs")),
  });
  const base = {
    s: { contacts: [], queues: [] },
    post: () => {},
    agent: { id: "agt_maya", display_name: "Maya" },
    disabled: false,
    live: false,
    softphoneOn: true,
    phone: mockPhone({ status: "idle" }),
  };
  const off = html(Interaction.Dial, { d: { ...base, reason: "Start phone" } });
  assert.match(off, /<input[^>]*aria-label="Phone number or contact"/);
  assert.match(off, /<button[^>]*class="primary"[^>]*disabled=""[^>]*>Call<\/button>/);
  assert.match(off, /<button[^>]*type="button"[^>]*class="sp-start"[^>]*>Start phone<\/button>/);
  assert.match(text(off), /Start phone/);

  const ready = html(Interaction.Dial, { d: { ...base, reason: "" } });
  assert.equal(ready.includes("sp-start"), false);
  assert.equal(text(ready).includes("Start phone"), false);

  const other = html(Interaction.Dial, {
    d: { ...base, softphoneOn: false, reason: "Set up phone" },
  });
  assert.equal(other.includes("sp-start"), false);
});
