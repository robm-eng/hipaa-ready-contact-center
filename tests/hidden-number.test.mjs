import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { existsSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { visibleText, person, number } from "../components/workspace/model.mjs";
import { describeTransfer } from "../components/workspace/bar.mjs";
import {
  callbacksView,
  callbackOfferView,
  waitingOrderView,
} from "../components/lines/view.mjs";
import { callbackCallBackEvents, LINE_EVENTS } from "../components/lines/events.mjs";
import {
  PREVIEW_NOW,
  PREVIEW_AGENT_ID,
  makePreviewState,
} from "../components/lines/fixtures.mjs";

const require = createRequire(import.meta.url);
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const swc = require("next/dist/build/swc");
const React = require("react");
const { renderToStaticMarkup } = require("react-dom/server");
const jsxRuntime = require("react/jsx-runtime");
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
const cache = new Map();
function loadFile(file) {
  if (cache.has(file)) return cache.get(file).exports;
  if (file.endsWith(".mjs")) return require(file);
  if (file.endsWith(".css")) return {};
  const module = { exports: {} };
  cache.set(file, module);
  const code = compile(file);
  const localRequire = (id) => {
    if (id === "react") return React;
    if (id === "react/jsx-runtime") return jsxRuntime;
    if (id.startsWith(".")) {
      const base = path.resolve(path.dirname(file), id);
      for (const candidate of [base, base + ".jsx", base + ".mjs", base + ".js", base + ".css"]) {
        if (existsSync(candidate) && statSync(candidate).isFile()) return loadFile(candidate);
      }
    }
    return require(id);
  };
  new Function("require", "module", "exports", code)(localRequire, module, module.exports);
  return module.exports;
}
const CallbacksList = loadFile(path.join(root, "components/lines/CallbacksList.jsx")).default;
const Operations = loadFile(path.join(root, "components/workspace/Operations.jsx")).default;

const hiddenCallback = (overrides = {}) => ({
  id: "cb_hidden",
  phone: "[redacted]",
  name: "Caller",
  reason: "Asked for a callback",
  status: "pending",
  queue_id: "q_intake",
  order_since: "2026-12-24T15:00:00.000Z",
  waiting_since: "2026-12-24T15:00:00.000Z",
  asked_count: 1,
  ...overrides,
});

test("visibleText maps hidden and removed numbers to plain words", () => {
  assert.equal(visibleText("[redacted]"), "Number hidden");
  assert.equal(visibleText("[redacted]", { record: { phone: "[redacted]", status: "pending", reason: "Asked" } }), "Number hidden");
  assert.equal(visibleText("[redacted]", { mode: "callback" }), "Number shows once you call back");
  assert.equal(visibleText("[redacted]", { mode: "caller" }), "Caller");
  assert.equal(
    visibleText("[redacted]", { record: { caller_number: "[redacted]", destination_number: "[redacted]" } }),
    "Number removed",
  );
  assert.equal(
    visibleText("[redacted]", { record: { phone: "[redacted]", status: "completed", reason: "[redacted]" } }),
    "Number removed",
  );
  assert.equal(visibleText("+14155550183"), "+1 (415) 555-0183");
  assert.equal(visibleText("+14155550183", { empty: "Withheld" }), "+1 (415) 555-0183");
  assert.equal(visibleText("", { empty: "Withheld" }), "Withheld");
});

test("hidden callbacks show Caller and the call back hint in the callbacks list only", () => {
  const state = makePreviewState();
  const cb = hiddenCallback();
  state.callbacks = [cb];
  const view = callbacksView(state, { now: PREVIEW_NOW });
  const row = view.rows[0];
  assert.equal(row.name, "Caller");
  assert.equal(row.hint, "Number shows once you call back");
  assert.equal(row.summary, "Asked for a callback");
  assert.equal(row.phone, "Number shows once you call back");
  assert.equal(row.callback.phone, "[redacted]");
  assert.deepEqual(callbackCallBackEvents(row.callback, PREVIEW_AGENT_ID), [
    { type: LINE_EVENTS.callbackClaim, callbackId: "cb_hidden", agentId: PREVIEW_AGENT_ID },
  ]);
  const html = renderToStaticMarkup(
    React.createElement(CallbacksList, {
      view,
      agentId: PREVIEW_AGENT_ID,
      onEvent: () => {},
      allowed: () => true,
      live: false,
    }),
  );
  assert.match(html, /<strong>Caller<\/strong>/);
  assert.match(html, /<small class="quiet">Number shows once you call back<\/small>/);
  assert.doesNotMatch(html, /\[redacted\]/);

  const offerState = makePreviewState({ offerMaya: true });
  offerState.callbacks = [hiddenCallback({ offered_agent_id: PREVIEW_AGENT_ID, offer_expires_at: "2026-12-24T15:20:00.000Z" })];
  const offer = callbackOfferView(offerState, PREVIEW_AGENT_ID, PREVIEW_NOW);
  assert.equal(offer.heading, "Caller");
  assert.equal(offer.phoneText, "Number hidden");
  assert.doesNotMatch(JSON.stringify(offer), /\[redacted\]/);

  const wait = waitingOrderView({ ...offerState, callbacks: [hiddenCallback()] }, PREVIEW_NOW);
  assert.equal(wait.rows[0].name, "Caller");
  assert.doesNotMatch(JSON.stringify(wait.rows), /\[redacted\]/);
});

test("retained callbacks show Number removed instead of the marker", () => {
  const state = makePreviewState();
  state.callbacks = [
    hiddenCallback({
      id: "cb_done",
      status: "completed",
      name: "Caller",
      reason: "[redacted]",
      ended_at: "2026-12-24T15:15:00.000Z",
    }),
    hiddenCallback({
      id: "cb_fail",
      status: "failed",
      name: "Caller",
      reason: "[redacted]",
    }),
  ];
  const view = callbacksView(state, { now: PREVIEW_NOW });
  assert.equal(view.rows.find((row) => row.id === "cb_fail").name, "Number removed");
  assert.equal(view.rows.find((row) => row.id === "cb_fail").summary, "Number removed");
  assert.equal(view.closed[0].label, "Number removed, completed");
  assert.doesNotMatch(JSON.stringify(view.rows.map(({ callback, ...row }) => row)), /\[redacted\]/);
});

test("History records show plain words and keep search and sort controls", () => {
  const state = makePreviewState();
  const base = {
    direction: "inbound",
    state: "ended",
    disposition: "Resolved",
    agent_id: "agt_maya",
    queue_id: "q_intake",
    line_id: "q_intake",
    created_at: "2026-12-24T15:00:00.000Z",
    connected_at: "2026-12-24T15:00:10.000Z",
    ended_at: "2026-12-24T15:01:00.000Z",
    caller_label: "Caller",
  };
  state.calls = [
    { ...base, id: "call_hidden", caller_number: "[redacted]", destination_number: "+13125550100" },
    { ...base, id: "call_removed", caller_number: "[redacted]", destination_number: "[redacted]" },
  ];
  state.queues = state.lines;
  state.legs = [];
  state.contacts = [];
  const html = renderToStaticMarkup(
    React.createElement(Operations, {
      d: { s: state, staff: [], live: false, recordsStatus: "ready", state },
      history: true,
    }),
  );
  assert.match(html, /Caller/);
  assert.match(html, /Number hidden/);
  assert.match(html, /Number removed/);
  assert.doesNotMatch(html, /\[redacted\]/);
  assert.match(html, /placeholder="Search caller, line, agent or ID"/);
  assert.match(html, /<option value="name">Caller name<\/option>/);
});

test("transfer and call bar show plain words for hidden and removed numbers", () => {
  const call = {
    id: "call_hidden",
    caller_label: "Caller",
    caller_number: "[redacted]",
    destination_number: "+13125550100",
    direction: "inbound",
    state: "held",
    queue_id: "q_intake",
    created_at: "2026-12-24T15:00:00.000Z",
    parts: [],
  };
  const hidden = describeTransfer({ call, viewerId: "agt_maya", now: PREVIEW_NOW, staff: [], lines: [] });
  assert.equal(hidden.caller.name, "Caller");
  assert.equal(hidden.caller.phone, "Number hidden");
  assert.equal(hidden.facts.find((f) => f.label === "Phone").value, "Number hidden");
  assert.equal(hidden.bar.who.name, "Caller");
  assert.doesNotMatch(JSON.stringify(hidden.caller) + JSON.stringify(hidden.facts), /\[redacted\]/);

  const retained = describeTransfer({
    call: { ...call, destination_number: "[redacted]", state: "ended" },
    viewerId: "agt_maya",
    now: PREVIEW_NOW,
    staff: [],
    lines: [],
  });
  assert.equal(retained.caller.phone, "Number removed");
  assert.equal(retained.facts.find((f) => f.label === "Phone").value, "Number removed");
});

test("hidden numbers do not match callbacks or contacts and searching does not see the marker", () => {
  const state = makePreviewState();
  const call = state.calls[0];
  const hiddenCall = { ...call, caller_number: "[redacted]", caller_label: "Caller" };
  const hiddenCb = hiddenCallback({ queue_id: call.queue_id });
  const who = person({ ...state, calls: [hiddenCall], callbacks: [hiddenCb], contacts: [] }, hiddenCall);
  assert.equal(who.callbacks.length, 0);
  assert.equal(who.name, "Caller");
  assert.equal(number(hiddenCall), "[redacted]");
});
