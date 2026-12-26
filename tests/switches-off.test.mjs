// All-off run: CC_TRANSFERS, CC_BUSY_LINES and CC_CALLBACKS are off,
// matching live today. Run with: npm run test:off
import test from "node:test";
import assert from "node:assert/strict";
import {
  busyLinesEnabled,
  callbacksEnabled,
  transfersEnabled,
  BUSY_LINES_ENV,
  CALLBACKS_ENV,
  TRANSFERS_ENV,
} from "../lib/access.mjs";
import { TRANSFERS_OFF_MESSAGE } from "../lib/refusal-messages.mjs";
import { errorText } from "../components/transfers/events.mjs";
import {
  IVR_INVALID_PREFIX,
  ivrGatherCommand,
  ivrMenuFor,
  ivrPromptWindowMs,
} from "../lib/ivr.mjs";
import { createCallEngine } from "../lib/call-engine.mjs";
import * as lines from "../lib/lines.mjs";
import { transferPlans } from "../lib/center/transfers.mjs";
import { stateForViewer } from "../lib/center/reads.mjs";
import { callDeadlines } from "../lib/center/tick.mjs";
import { describeTransfer } from "../components/workspace/bar.mjs";

// This file checks the all-off behavior even when the main test run turns the
// switches on through its own environment. Each test file is its own process.
delete process.env.CC_TRANSFERS;
delete process.env.CC_BUSY_LINES;
delete process.env.CC_CALLBACKS;

const T0 = Date.parse("2026-12-24T12:00:00.000Z");
const iso = (ms = T0) => new Date(ms).toISOString();

test("all-off: switches are off and only the exact value 1 turns them on", () => {
  assert.equal(busyLinesEnabled(), false);
  assert.equal(callbacksEnabled(), false);
  assert.equal(transfersEnabled(), false);
  assert.equal(BUSY_LINES_ENV, "CC_BUSY_LINES");
  assert.equal(CALLBACKS_ENV, "CC_CALLBACKS");
  assert.equal(TRANSFERS_ENV, "CC_TRANSFERS");
  for (const env of [{}, { CC_TRANSFERS: "0" }, { CC_TRANSFERS: "" }, { CC_TRANSFERS: "true" }, { CC_TRANSFERS: "yes" }]) {
    assert.equal(transfersEnabled(env), false);
  }
  for (const env of [{}, { CC_BUSY_LINES: "0" }, { CC_BUSY_LINES: "" }, { CC_BUSY_LINES: "true" }, { CC_BUSY_LINES: "yes" }]) {
    assert.equal(busyLinesEnabled(env), false);
  }
  for (const env of [{}, { CC_CALLBACKS: "0" }, { CC_CALLBACKS: "" }, { CC_CALLBACKS: "true" }, { CC_CALLBACKS: "yes" }]) {
    assert.equal(callbacksEnabled(env), false);
  }
  assert.equal(transfersEnabled({ CC_TRANSFERS: "1" }), true);
  assert.equal(transfersEnabled({ CC_TRANSFERS: " 1 " }), true);
  assert.equal(busyLinesEnabled({ CC_BUSY_LINES: "1" }), true);
  assert.equal(busyLinesEnabled({ CC_BUSY_LINES: " 1 " }), true);
  assert.equal(callbacksEnabled({ CC_CALLBACKS: "1" }), true);
  assert.equal(callbacksEnabled({ CC_CALLBACKS: " 1 " }), true);
});

test("all-off: center exposes both switches as false for the UI", async () => {
  const fakeApp = { read: () => ({ snapshot: { settings: {} } }) };
  const state = await stateForViewer(fakeApp, null, { light: true });
  assert.equal(state.transfersEnabled, false);
  assert.equal(state.busyLinesEnabled, false);
  assert.equal(state.callbacksEnabled, false);
});

test("all-off: new transfer starts are refused with a plain message and change nothing", () => {
  assert.equal(errorText("transfers_off"), TRANSFERS_OFF_MESSAGE);
  assert.match(errorText("transfers_off"), /Transfers are turned off right now/);
  assert.doesNotMatch(errorText("transfers_off"), /flag|environment|CC_|feature/i);
  const plans = transferPlans();
  for (const type of ["transfer.start", "transfer.bringIn"]) {
    const outcome = plans[type]({}, { type, callId: "call_1", agentId: "agt_maya" }, T0);
    assert.deepEqual(outcome, {
      changes: {},
      keys: [],
      commands: [],
      result: { ok: false, error: "transfers_off" },
    });
  }
  // Other transfer steps stay wired so an open transfer can finish.
  for (const type of ["transfer.answer", "transfer.cancel", "transfer.sendNow", "transfer.take", "transfer.leave"]) {
    assert.equal(typeof plans[type], "function");
  }
});

test("all-off: no Transfer button on a live call, and the live bar matches", () => {
  const call = {
    id: "call_live", state: "bridged", direction: "inbound", agent_id: "agt_maya",
    queue_id: "q_intake", caller_label: "Jordan Alvarez", caller_number: "+14155550181",
    connected_at: iso(T0 - 5000), created_at: iso(T0 - 5000), queue_entered_at: iso(T0 - 5000),
    disposition: null, transfer: null, joining: null,
    parts: [{
      id: "part_1", agent_id: "agt_maya", name: "Maya Chen", role: "owner",
      started_at: iso(T0 - 5000), ended_at: null,
    }],
  };
  const staff = [{ agentId: "agt_maya", name: "Maya Chen", role: "Intake Coordinator" }];
  const input = { call, staff, lines: [], presence: {}, viewerId: "agt_maya", now: T0 };
  const hidden = describeTransfer({ ...input, allowed: () => false });
  assert.equal(hidden.screen, "live");
  assert.equal(hidden.bar.buttons.some((button) => button.name === "transfer"), false);
  assert.ok(hidden.bar.buttons.some((button) => button.name === "hangup"));
  const shown = describeTransfer({ ...input, allowed: () => true });
  assert.ok(shown.bar.buttons.some((button) => button.name === "transfer"));
});

test("all-off: busy lines keep live f3679c9 rules (no limits, live overflow, no waiting key)", () => {
  const CLOSED = { days: [], open: "08:00", close: "18:00", timezone: "UTC" };
  const makeState = ({
    line = {}, calls = [], callbacks = [], agents, target = null,
  } = {}) => {
    const l1 = {
      id: "l1", name: "l1", skill: "triage", priority: 0, max_wait_seconds: 1,
      max_waiting: 0, overflow_queue_id: "l2", business_hours: CLOSED, ...line,
    };
    return {
      lines: target ? [l1, target] : [l1],
      agents: agents ?? [{
        id: "a1", display_name: "a1", status: "Available", signed_in: true,
        browser_present: true, active: true,
        skills: [{ skill: "triage", proficiency: 9 }, { skill: "intake", proficiency: 5 }],
        ready_since: iso(T0),
      }],
      calls: calls.map((call, i) => ({
        id: `c${i + 1}`, state: "ivr", caller_number: `+1415555010${i}`, caller_label: "Riley",
        destination_number: "+13125550100", queue_id: null, line_id: null, skill: null,
        priority: null, created_at: iso(T0), ...call,
      })),
      callbacks: callbacks.map((callback, i) => ({
        id: `cb${i + 1}`, phone: "+14155550199", name: "Riley", reason: "Callback requested",
        queue_id: "l1", skill: "triage", source: "caller_id", source_call_id: null,
        scheduled_at: null, status: "pending", call_id: null, agent_id: null,
        disposition: null, last_error: null, waiting_since: iso(T0), order_since: null,
        next_try_at: null, attempts: 0, asked_count: 1, claimed_at: null,
        offered_agent_id: null, offer_expires_at: null, skipped_agent_ids: [],
        skipped_until: null, created_at: iso(T0), updated_at: iso(T0),
        started_at: null, ended_at: null, ...callback,
      })),
    };
  };
  // Off has no line limits or after-hours rules: closed and full still accept.
  const routed = lines.onRouteToLine(makeState({ calls: [{}] }), {
    callId: "c1", lineId: "l1", now: T0,
  });
  assert.equal(routed.state.calls[0].state, "queued");
  assert.equal(routed.state.calls[0].queue_id, "l1");
  assert.equal(routed.events.some((event) => event.type === "line_closed"), false);
  assert.equal(
    routed.commands.some((command) => command.type === "say" && command.clips.includes("after_hours")),
    false,
  );

  const full = lines.onRouteToLine(
    makeState({
      calls: [
        { state: "queued", queue_id: "l1", line_id: "l1", skill: "triage", waiting_since: iso(T0), wait_entered_at: iso(T0), overflow_count: 0 },
        {},
      ],
    }),
    { callId: "c2", lineId: "l1", now: T0 },
  );
  assert.equal(full.state.calls[1].state, "queued");
  assert.equal(full.state.calls[1].queue_id, "l1");

  const after = lines.afterHours(makeState({ calls: [{}] }), { callId: "c1", lineId: "l1", now: T0 });
  assert.equal(after.changed, false);
  assert.equal(after.commands.length, 0);

  const moved = lines.enqueueTransferred(
    makeState({ calls: [{ state: "bridged" }] }),
    { callId: "c1", lineId: "l1", now: T0 },
  );
  assert.equal(moved.ok, true, JSON.stringify(moved));
  assert.equal(moved.state.calls[0].state, "queued");

  // Waiting keys 4 and 1 are ignored off; typed digits are not collected.
  const waiting = makeState({
    calls: [{
      state: "queued", queue_id: "l1", line_id: "l1", skill: "triage",
      waiting_since: iso(T0), wait_entered_at: iso(T0), overflow_count: 0,
    }],
  });
  for (const digit of ["4", "1"]) {
    const pressed = lines.onCallerKey(waiting, { callId: "c1", digit, now: T0 });
    assert.equal(pressed.changed, false);
    assert.equal(pressed.state.callbacks.length, 0);
    assert.equal(pressed.commands.length, 0);
  }

  const typed = makeState({
    calls: [{
      state: "queued", queue_id: "l1", line_id: "l1", skill: "triage", caller_number: null,
      waiting_since: iso(T0), wait_entered_at: iso(T0), overflow_count: 0,
      typed_mode: "entry", typed_digits: "415", typed_deadline: iso(T0 + 8000),
    }],
  });
  const typedFour = lines.onCallerKey(typed, { callId: "c1", digit: "4", now: T0 });
  assert.equal(typedFour.changed, false);
  assert.equal(typedFour.state.calls[0].typed_digits, "415");

  // Callbacks stay listed and claimable even when the line is closed and the
  // row has no call order yet.
  const claimed = lines.claimCallback(makeState({ callbacks: [{}] }), {
    callbackId: "cb1", agentId: "a1", now: T0,
  });
  assert.equal(claimed.ok, true, JSON.stringify(claimed));
  assert.equal(claimed.commands[0].type, "dialCallback");
  assert.equal(claimed.state.callbacks[0].status, "calling");

  // Live overflow line: waiting max_wait_seconds moves to the overflow line
  // and speaks the overflow words; no apology clip.
  const waited = lines.tick(
    makeState({
      line: { overflow_queue_id: "l2" },
      target: {
        id: "l2", name: "l2", skill: "intake", priority: 3, max_wait_seconds: 600,
        max_waiting: 0, overflow_queue_id: null, business_hours: null,
      },
      calls: [{
        state: "queued", queue_id: "l1", line_id: "l1", skill: "triage", priority: 0,
        waiting_since: iso(T0 - 120000), wait_entered_at: iso(T0 - 50000),
        queue_entered_at: iso(T0 - 50000),
        last_offer_clip_at: iso(T0 - 40000), last_clip_at: iso(T0 - 40000), overflow_count: 0,
      }],
    }),
    T0,
  );
  assert.equal(waited.state.calls[0].queue_id, "l2");
  assert.equal(waited.state.calls[0].line_id, "l2");
  assert.equal(waited.state.calls[0].skill, "intake");
  assert.equal(waited.state.calls[0].priority, 3);
  assert.ok(waited.events.some((event) => event.type === "overflowed"));
  assert.ok(
    waited.commands.some(
      (command) =>
        command.type === "speak_line" &&
        command.text === "Please hold while we connect you with l2.",
    ),
  );
  assert.equal(
    waited.commands.some((command) => Array.isArray(command.clips) && command.clips.includes("apology")),
    false,
  );

  // Off keeps the live queue_max_wait deadline when overflow is configured.
  const records = {
    settings: {},
    "queue:q1": { id: "q1", max_wait_seconds: 60, overflow_queue_id: "q2" },
    "queue:q2": { id: "q2" },
    "call:c1": {
      id: "c1", state: "queued", queue_id: "q1",
      queue_entered_at: iso(T0 - 120000), waiting_since: iso(T0 - 120000), created_at: iso(T0 - 120000),
    },
  };
  assert.equal(callDeadlines(records).some((deadline) => deadline.kind === "queue_max_wait"), true);
});

test("all-off: IVR menu and closed hours match live f3679c9", () => {
  const menu = ivrMenuFor({ queueMap: { "1": "q_intake", "2": "q_referral", "3": "q_triage" } });
  assert.match(menu.first, /Press 1 to speak with someone/);
  assert.equal(
    menu.second,
    "Press 2 for billing, 3 for tier 2 triage, or 4 to request a callback. Or stay on the line.",
  );
  assert.equal(ivrGatherCommand({ validDigits: undefined }).valid_digits, "1234");

  const engine = createCallEngine();
  engine.upsertRoute({
    phone_number: "+12028675300",
    business_hours: { days: [], open: "08:00", close: "18:00", timezone: "UTC" },
    queue_map: { "1": "q_intake", "2": "q_referral", "3": "q_triage" },
    default_queue: "q_intake",
  });
  const started = engine.startInboundIvr({
    caller_number: "+14155550186",
    destination_number: "+12028675300",
    call_control_id: "cust-off-ivr",
    now: T0,
  });
  assert.equal(started.after_hours, true);
  assert.equal(started.call.after_hours, true);
  assert.equal(
    started.call.after_hours_message,
    "Our office is currently closed. Press 4 to request a callback, or stay on the line for the next available team member.",
  );
  assert.equal(started.valid_digits, "1234");
  assert.match(started.menu_prompt, /currently closed\. Press 4 to request a callback/i);
  assert.match(started.menu_prompt, /4 to request a callback\. Or stay on the line\.<\/speak>$/);

  // Key 4 creates a pending callback, speaks the confirmation and hangs up.
  const pressedFour = engine.routeIvr(started.call.id, "4");
  assert.equal(pressedFour.retry, undefined);
  assert.equal(pressedFour.callbackMenu, undefined);
  assert.equal(pressedFour.routed_by, "4");
  assert.equal(pressedFour.call.state, "ended");
  assert.equal(pressedFour.call.disposition, "Callback requested");
  assert.equal(pressedFour.call.ivr_stage, "callback");
  assert.ok(pressedFour.call.callback_id);
  assert.ok(pressedFour.call.ended_at);
  assert.equal(pressedFour.call.held, false);
  const callbacks = engine.snapshot().callbacks;
  assert.equal(callbacks.length, 1);
  assert.equal(callbacks[0].id, pressedFour.call.callback_id);
  assert.equal(callbacks[0].phone, "+14155550186");
  assert.equal(callbacks[0].name, "Inbound caller");
  assert.equal(callbacks[0].reason, "Callback requested from phone menu");
  assert.equal(callbacks[0].queue_id, "q_intake");
  assert.equal(callbacks[0].skill, "intake");
  assert.equal(callbacks[0].source, "ivr");
  assert.equal(callbacks[0].source_call_id, started.call.id);
  assert.equal(callbacks[0].status, "pending");
  assert.equal(pressedFour.commands[0].type, "speak");
  assert.equal(
    pressedFour.commands[0].payload,
    "Thank you. We have your callback request and will call you back during business hours.",
  );
  assert.equal(pressedFour.commands[1].type, "hangup");

  // A fresh call that times out routes to the default queue with the hold line.
  const timingOut = engine.startInboundIvr({
    caller_number: "+14155550184",
    destination_number: "+12028675300",
    call_control_id: "cust-off-ivr-timeout",
    now: T0,
  });
  const timeout = engine.routeIvr(timingOut.call.id, "", { reason: "timeout" });
  assert.equal(timeout.routed_by, "timeout");
  assert.equal(timeout.queue.id, "q_intake");
  assert.equal(timeout.callbackMenu, undefined);
  assert.equal(timeout.call.state, "queued");
  assert.equal(timeout.call.queue_entered_at != null, true);
  assert.equal(timeout.commands[0].type, "speak");
  assert.equal(timeout.commands[0].payload, "Thanks. Please hold while we connect you.");

  // An invalid key re-offers with valid digits 1234, then key 1 routes.
  const invalid = engine.startInboundIvr({
    caller_number: "+14155550185",
    destination_number: "+12028675300",
    call_control_id: "cust-off-ivr-invalid",
    now: T0,
  });
  const wrong = engine.routeIvr(invalid.call.id, "9");
  assert.equal(wrong.retry, true);
  assert.equal(wrong.commands[0].type, "gather");
  assert.equal(wrong.commands[0].valid_digits, "1234");
  assert.ok(wrong.commands[0].payload.startsWith(`<speak>${IVR_INVALID_PREFIX}`));
  const one = engine.routeIvr(invalid.call.id, "1", { attempt: 1 });
  assert.equal(one.routed_by, "1");
  assert.equal(one.queue.id, "q_intake");
  assert.equal(one.commands[0].payload, "Thanks. Please hold while we connect you.");
  assert.ok(ivrPromptWindowMs(started.menu_prompt) > 0);
});
