import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { BAR_BUTTONS, describeBar, describeTransfer } from "../components/workspace/bar.mjs";
import { buildRecord } from "../components/transfers/record.mjs";
import { buildScene, STAFF, LINES, presenceAt } from "./helpers/transfer-fixtures.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const NOW = Date.parse("2026-12-24T12:00:00.000Z");

function liveInput(overrides = {}) {
  const agent = {
    id: "agt_maya",
    kind: "agent",
    display_name: "Maya Chen",
    status: "Busy",
    endpoint_value: "",
    skills: [{ skill: "intake" }],
  };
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
    staff_audio: "browser",
    ...overrides.call,
  };
  const stage = overrides.stage === undefined ? call : overrides.stage;
  const d = {
    stage,
    call: overrides.call === null ? undefined : call,
    wrap: overrides.wrap,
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
    reason: overrides.reason ?? "",
    post: async () => true,
    disabled: false,
    live: true,
    softphoneOn: overrides.softphoneOn ?? true,
    phone: overrides.phone ?? { muted: false, callId: "call-1" },
    error: overrides.error ?? "",
  };
  return {
    d,
    page: overrides.page ?? "work",
    held: overrides.held ?? false,
    holdBusy: overrides.holdBusy ?? false,
    tool: overrides.tool ?? "",
    kind: "live",
  };
}

test("BAR_BUTTONS is one table with name, icon, label, pressed and event for every button", () => {
  assert.ok(Array.isArray(BAR_BUTTONS) && BAR_BUTTONS.length > 0);
  const names = new Set();
  for (const row of BAR_BUTTONS) {
    assert.equal(typeof row.name, "string");
    assert.equal(names.has(row.name), false, `duplicate button ${row.name}`);
    names.add(row.name);
    for (const key of ["name", "icon", "label", "pressed", "event"]) {
      assert.ok(Object.prototype.hasOwnProperty.call(row, key), `${row.name} has ${key}`);
    }
    assert.ok(typeof row.event === "string" && row.event.length > 0);
  }
  // The transfer screen owns talk first, go back, send and leave through the
  // same button table; no other bar buttons exist.
  assert.deepEqual([...names].sort(), [
    "answer", "back", "bring_everyone_in", "cancel", "decline", "go_back",
    "hangup", "hold", "keypad", "leave", "mute", "send", "take", "transfer",
  ]);
});

test("describeBar draws one live description with facts, timer and table buttons", () => {
  const bar = describeBar(liveInput({ held: false }));
  assert.equal(bar.kind, "live");
  assert.equal(bar.tone, "live");
  assert.equal(bar.state, "Connected");
  assert.equal(bar.hint, "");
  assert.equal(bar.hero, true);
  assert.equal(bar.big, true);
  assert.deepEqual(bar.timer, {
    start: "2026-12-23T12:00:01.000Z",
    end: undefined,
    label: "Call time ",
  });
  assert.deepEqual(bar.who, { name: "Fictional caller", sub: "General Support" });
  assert.deepEqual(
    bar.facts.map((f) => [f.label, f.value]),
    [
      ["Phone", "+1 (415) 555-0181"],
      ["Line", "General Support"],
      ["Direction", "Inbound"],
      ["Waited", "00:01"],
      ["Previous calls", "0"],
    ],
  );
  // The transfer screen is the one transfer surface, so the Transfer button
  // shows on every connected call, browser phone or external phone.
  assert.deepEqual(
    bar.buttons.map((b) => b.name),
    ["mute", "hold", "keypad", "transfer", "hangup"],
  );
  for (const button of bar.buttons) {
    assert.ok("name" in button && "icon" in button && "label" in button);
    assert.ok("pressed" in button && "event" in button);
  }
  const mute = bar.buttons.find((b) => b.name === "mute");
  assert.equal(mute.pressed, false);
  assert.equal(mute.icon, "mute");
  assert.equal(mute.label, "Mute");
  assert.equal(mute.event, "toggle_mute");
  assert.equal(mute.shortcut, "M");

  const muted = describeBar(liveInput({ phone: { muted: true, callId: "call-1" } }));
  const unmute = muted.buttons.find((b) => b.name === "mute");
  assert.equal(unmute.pressed, true);
  assert.equal(unmute.label, "Unmute");
  assert.equal(muted.muted, true);

  const reported = describeBar(liveInput({
    phone: { muted: false, callId: "call-1", gateMessage: "You are live with the caller" },
  }));
  assert.equal(reported.hint, "You are live with the caller");

  const held = describeBar(liveInput({ held: true, holdBusy: true }));
  const hold = held.buttons.find((b) => b.name === "hold");
  assert.equal(hold.pressed, true);
  assert.equal(hold.label, "Resume");
  assert.equal(hold.busy, true);
  assert.equal(hold.shortcut, "H");

  const legacy = describeBar(liveInput({ softphoneOn: false, phone: { muted: false, callId: "call-1" } }));
  assert.ok(legacy.buttons.some((b) => b.name === "transfer"));

  const history = describeBar(liveInput({ page: "history" }));
  assert.equal(history.hero, false);
  assert.equal(history.showWho, true);
  assert.equal(history.big, false);
  assert.deepEqual(history.link, { href: "#work", label: "Open call" });
});

test("describeBar covers offered, consulting, wrapped and idle states", () => {
  const offered = describeBar(
    liveInput({
      call: null,
      stage: {
        id: "call-2",
        state: "agent_ringing",
        direction: "inbound",
        queue_id: "q_intake",
        caller_label: "Fictional caller",
        caller_number: "+14155550181",
        created_at: "2026-12-23T12:00:00.000Z",
        offered_agent_id: "agt_maya",
      },
      reason: "Call in progress",
    }),
  );
  assert.equal(offered.state, "Incoming call");
  assert.equal(offered.hint, "Call in progress");
  assert.deepEqual(offered.buttons.map((b) => b.name), ["answer", "decline"]);
  assert.equal(offered.buttons[0].shortcut, "A");
  assert.equal(offered.buttons[1].shortcut, "D");
  assert.equal(offered.timer.label, "Wait time ");

  const offeredReady = describeBar(
    liveInput({
      call: null,
      stage: {
        id: "call-3",
        state: "agent_ringing",
        direction: "inbound",
        queue_id: "q_intake",
        caller_label: "Fictional caller",
        caller_number: "+14155550181",
        created_at: "2026-12-23T12:00:00.000Z",
        agent_id: "agt_maya",
      },
      reason: "",
    }),
  );
  assert.equal(offeredReady.hint, "Answer in your browser");

  const offeredOff = describeBar(
    liveInput({
      call: null,
      stage: {
        id: "call-4",
        state: "agent_ringing",
        direction: "inbound",
        queue_id: "q_intake",
        caller_label: "Fictional caller",
        caller_number: "+14155550181",
        created_at: "2026-12-23T12:00:00.000Z",
        agent_id: "agt_maya",
      },
      reason: "Start phone",
    }),
  );
  assert.equal(offeredOff.hint, "Start your phone to make calls.");

  const ringing = describeBar(
    liveInput({
      call: null,
      stage: {
        id: "call-2",
        state: "agent_ringing",
        direction: "inbound",
        queue_id: "q_intake",
        caller_label: "Fictional caller",
        caller_number: "+14155550181",
        created_at: "2026-12-23T12:00:00.000Z",
        offered_agent_id: "agt_maya",
      },
      reason: "",
    }),
  );
  assert.equal(ringing.state, "Incoming call");
  assert.equal(ringing.hint, "Answer in your browser");
  assert.deepEqual(ringing.buttons.map((b) => b.name), ["answer", "decline"]);

  const blocked = describeBar(
    liveInput({
      call: null,
      stage: {
        id: "call-2",
        state: "agent_ringing",
        direction: "inbound",
        queue_id: "q_intake",
        caller_label: "Fictional caller",
        caller_number: "+14155550181",
        created_at: "2026-12-23T12:00:00.000Z",
        offered_agent_id: "agt_maya",
      },
      reason: "Start phone",
    }),
  );
  assert.equal(blocked.hint, "Start your phone to make calls.");

  const day = new Date();
  day.setHours(9, 0, 0, 0);
  const start = day.getTime();
  const iso = (ms) => new Date(ms).toISOString();
  const call = (id, at, minutes, agentId = "agt_maya") => ({
    id,
    agent_id: agentId,
    direction: "inbound",
    created_at: iso(at),
    connected_at: iso(at),
    ended_at: iso(at + minutes * 60000),
  });
  const idle = describeBar({
    kind: "idle",
    page: "work",
    d: {
      reason: "Set up phone",
      live: true,
      agent: { id: "agt_maya", display_name: "Maya Chen" },
      s: {
        calls: [
          call("c1", start, 10),
          call("c2", start + 20 * 60000, 15),
          call("c3", start + 40 * 60000, 5, "agt_other"),
        ],
      },
    },
  });
  assert.equal(idle.kind, "idle");
  assert.equal(idle.tone, "idle");
  assert.equal(idle.state, "Set up phone");
  assert.equal(idle.hero, true);
  assert.equal(idle.big, false);
  assert.equal(idle.link.href, "#setup");
  assert.deepEqual(idle.today, [
    { label: "Calls today", value: "2" },
    { label: "Talk time", value: "25 min" },
  ]);
  assert.equal(Object.hasOwn(idle, "bigTitle"), false);
  assert.equal(Object.hasOwn(idle, "strands"), false);
});

test("describeBar and describeTransfer share the transfer bar description", () => {
  const built = buildScene("live", NOW);
  const input = {
    kind: "transfer",
    call: built.call,
    staff: STAFF,
    lines: LINES,
    presence: presenceAt(NOW),
    viewerId: built.viewerId,
    now: NOW,
    panel: built.panel,
  };
  const view = describeTransfer(input);
  const bar = describeBar(input);
  assert.deepEqual(bar, view.bar);
  assert.equal(view.screen, "live");
  assert.equal(bar.kind, "transfer");
  assert.equal(bar.tone, "live");
  assert.equal(bar.state, "Connected");
  assert.deepEqual(bar.buttons.map((b) => b.name), ["mute", "hold", "keypad", "transfer", "hangup"]);
  assert.equal(bar.buttons.find((b) => b.name === "keypad").icon, "dial");
  assert.equal(bar.buttons.find((b) => b.name === "hangup").className, "hangup");
  assert.deepEqual(
    bar.facts.map((f) => [f.label, f.value]),
    [
      ["Phone", "+1 (415) 555-0181"],
      ["Line", "General Support"],
      ["Direction", "Inbound"],
      ["Previous calls", "4"],
    ],
  );
  assert.ok(bar.timer && bar.timer.label === null);
  assert.equal(bar.timer.start, view.bar.timeStart);
  assert.deepEqual(bar.who, { name: "Jordan Alvarez", sub: "General Support" });

  const record = buildRecord(input);
  assert.deepEqual(record.bar, bar);
  assert.deepEqual(record.big, bar.facts);
});

test("record and CallBar take the bar description from the shared bar module", () => {
  const recordSource = readFileSync(path.join(root, "components/transfers/record.mjs"), "utf8");
  const barSource = readFileSync(path.join(root, "components/workspace/bar.mjs"), "utf8");
  const callBarSource = readFileSync(path.join(root, "components/workspace/CallBar.jsx"), "utf8");
  assert.match(recordSource, /describeTransfer/);
  assert.match(recordSource, /workspace\/bar\.mjs/);
  assert.doesNotMatch(recordSource, /if \(isGate\)/);
  assert.match(barSource, /export function describeBar/);
  assert.match(barSource, /export const BAR_BUTTONS/);
  assert.match(callBarSource, /from "\.\/bar\.mjs"/);
  assert.match(callBarSource, /bar\.buttons\.map/);
  assert.doesNotMatch(callBarSource, /function Plain\(|function Idle\(|switch \(name\)/);
});
