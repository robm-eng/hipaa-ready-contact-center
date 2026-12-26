// CC_CALLBACKS is off by default. With busy lines on and call backs off,
// callers wait with music and position clips only: no callback offers, no
// press-1 words from waiting/full/closed/no-staff routes, and no callback
// deadlines. Menu key 4 still works as it does today.
import test from "node:test";
import assert from "node:assert/strict";
import {
  CALLBACKS_ENV,
  callbacksEnabled,
  featureSwitches,
} from "../lib/access.mjs";
import {
  CLIPS,
  lineRule,
  onRouteToLine,
  onCallerKey,
  tick,
  onSayDone,
  chooseOffers,
  rankEntries,
  FIRST_CLIP_DELAY_MS,
  REPEAT_POSITION_MS,
  OFFER_EVERY_MS,
} from "../lib/lines.mjs";
import { callDeadlines } from "../lib/center/tick.mjs";

const T0 = Date.parse("2026-12-24T15:00:00.000Z");
const iso = (ms = T0) => new Date(ms).toISOString();
const s = (sec) => T0 + sec * 1000;
const CLOSED = { days: [], open: "08:00", close: "18:00", timezone: "UTC" };

function withSwitch(values, fn) {
  const previous = {
    CC_BUSY_LINES: process.env.CC_BUSY_LINES,
    CC_CALLBACKS: process.env.CC_CALLBACKS,
  };
  for (const [key, value] of Object.entries(values)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  try {
    return fn();
  } finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

function makeLine(id, overrides = {}) {
  return {
    id,
    name: id,
    skill: "triage",
    priority: 0,
    max_wait_seconds: 600,
    max_waiting: null,
    overflow_queue_id: null,
    business_hours: null,
    ...overrides,
  };
}

function makeAgent(id = "a1", overrides = {}) {
  return {
    id,
    display_name: id,
    status: "Available",
    signed_in: true,
    browser_present: true,
    active: true,
    skills: [{ skill: "triage", proficiency: 5 }],
    ready_since: iso(T0),
    ...overrides,
  };
}

function makeCall(id = "c1", overrides = {}) {
  return {
    id,
    state: "ivr",
    caller_number: "+14155550123",
    caller_label: "Riley",
    destination_number: "+13125550100",
    queue_id: null,
    line_id: null,
    skill: null,
    priority: null,
    created_at: iso(T0),
    ...overrides,
  };
}

function queuedCall(id, line, overrides = {}) {
  const entered = overrides.waiting_since ?? iso(T0);
  return {
    id,
    state: "queued",
    caller_number: "+14155550123",
    caller_label: "Riley",
    destination_number: "+13125550100",
    queue_id: line.id,
    line_id: line.id,
    skill: line.skill,
    priority: line.priority ?? 0,
    waiting_since: entered,
    wait_entered_at: overrides.wait_entered_at ?? entered,
    last_offer_clip_at: null,
    last_clip_at: null,
    last_position: null,
    overflow_count: 0,
    created_at: entered,
    ...overrides,
  };
}

function makeState({ lines, agents = [], calls = [], callbacks = [] } = {}) {
  return {
    lines: structuredClone(lines ?? [makeLine("l1")]),
    agents: structuredClone(agents),
    calls: structuredClone(calls),
    callbacks: structuredClone(callbacks),
  };
}

function cbRow(id, lineId, phone, overrides = {}) {
  return {
    id,
    phone,
    name: "Riley",
    reason: "Callback requested",
    queue_id: lineId,
    skill: "triage",
    source: "caller_id",
    source_call_id: null,
    scheduled_at: null,
    status: "pending",
    call_id: null,
    agent_id: null,
    disposition: null,
    last_error: null,
    waiting_since: iso(T0),
    order_since: iso(T0),
    next_try_at: null,
    attempts: 0,
    asked_count: 1,
    claimed_at: null,
    offered_agent_id: null,
    offer_expires_at: null,
    skipped_agent_ids: [],
    skipped_until: null,
    created_at: iso(T0),
    updated_at: iso(T0),
    started_at: null,
    ended_at: null,
    ...overrides,
  };
}

const sayClips = (result) => result.commands.find((c) => c.type === "say")?.clips ?? [];
const sayWords = (clips) => clips.map((id) => CLIPS[id]).join(" ");

test("switch: CC_CALLBACKS is off by default, exact 1 turns it on, and only gates callback rules", () => {
  assert.equal(CALLBACKS_ENV, "CC_CALLBACKS");
  withSwitch({ CC_BUSY_LINES: undefined, CC_CALLBACKS: undefined }, () => {
    assert.equal(callbacksEnabled(), false);
    assert.equal(callbacksEnabled({}), false);
  });
  for (const env of [
    {},
    { CC_CALLBACKS: "0" },
    { CC_CALLBACKS: "" },
    { CC_CALLBACKS: "true" },
    { CC_CALLBACKS: "yes" },
  ]) {
    assert.equal(callbacksEnabled(env), false);
  }
  assert.equal(callbacksEnabled({ CC_CALLBACKS: "1" }), true);
  assert.equal(callbacksEnabled({ CC_CALLBACKS: " 1 " }), true);
  assert.deepEqual(featureSwitches({ CC_PERSON_LOGIN: "1", CC_BUSY_LINES: "1", CC_CALLBACKS: "0" }), {
    personLogin: true, transfers: false, busyLines: true, supervision: false, callbacks: false,
  });
  assert.deepEqual(featureSwitches({ CC_BUSY_LINES: "1", CC_CALLBACKS: "1" }).callbacks, true);

  const busyOff = { CC_BUSY_LINES: "0", CC_CALLBACKS: "1" };
  const busyOnCallbacksOff = { CC_BUSY_LINES: "1", CC_CALLBACKS: "0" };
  const busyOnCallbacksOn = { CC_BUSY_LINES: "1", CC_CALLBACKS: "1" };
  for (const name of ["waitingCallbackKey", "typedNumber", "callbackRetries", "callbackOrdering"]) {
    assert.equal(lineRule(name, busyOff), false, `${name} busy lines off`);
    assert.equal(lineRule(name, busyOnCallbacksOff), false, `${name} call backs off`);
    assert.equal(lineRule(name, busyOnCallbacksOn), true, `${name} call backs on`);
  }
  assert.equal(lineRule("menuCallbackKey", busyOnCallbacksOff), true);
  assert.equal(lineRule("lineLimits", busyOnCallbacksOff), true);
  assert.equal(lineRule("engineRoutesLines", busyOnCallbacksOff), false);
  assert.equal(lineRule("waitingClips", busyOnCallbacksOff), true);
});

test("waiting with call backs off: music opens on route, position clips only, no offer or apology cadence", () => {
  withSwitch({ CC_BUSY_LINES: "1", CC_CALLBACKS: "0" }, () => {
    const line = makeLine("l1");
    const routed = onRouteToLine(
      makeState({ lines: [line], agents: [makeAgent()], calls: [makeCall()] }),
      { callId: "c1", lineId: "l1", now: T0 },
    );
    assert.deepEqual(routed.commands.map((c) => c.type), ["openStream", "hold"]);
    assert.equal(sayClips(routed).length, 0);

    const queued = makeState({
      lines: [line],
      agents: [makeAgent()],
      calls: [queuedCall("c1", line)],
    });
    assert.equal(tick(queued, s(FIRST_CLIP_DELAY_MS / 1000 - 1)).commands.length, 0);
    const first = tick(queued, s(10));
    assert.deepEqual(sayClips(first), ["position_1"]);
    assert.doesNotMatch(sayWords(sayClips(first)), /press|call back/i);
    assert.equal(first.state.calls[0].last_position, 1);
    assert.equal(first.state.calls[0].say_active, true);

    const done = onSayDone(first.state, { callId: "c1", reason: "ended", now: s(11) });
    const cadence = tick(done.state, s(11 + OFFER_EVERY_MS / 1000));
    assert.equal(cadence.commands.some((c) => c.callId === "c1"), false);
    assert.deepEqual(cadence.events.filter((e) => e.type === "clip_played"), []);

    const dropped = makeState({
      lines: [line],
      agents: [makeAgent()],
      calls: [queuedCall("c1", line, {
        last_position: 2,
        last_clip_at: iso(s(5)),
        last_offer_clip_at: iso(s(5)),
      })],
    });
    const drop = tick(dropped, s(5 + REPEAT_POSITION_MS / 1000 + 1));
    assert.deepEqual(sayClips(drop), ["position_1"]);
    assert.equal(drop.state.calls[0].last_position, 1);
  });

  withSwitch({ CC_BUSY_LINES: "1", CC_CALLBACKS: "1" }, () => {
    const line = makeLine("l1");
    const queued = makeState({
      lines: [line],
      agents: [makeAgent()],
      calls: [queuedCall("c1", line)],
    });
    const first = tick(queued, s(10));
    assert.deepEqual(sayClips(first), ["position_1", "callback_offer"]);
  });
});

test("waiting with call backs off: overflow keeps notice and position behavior, without callback words or apology", () => {
  withSwitch({ CC_BUSY_LINES: "1", CC_CALLBACKS: "0" }, () => {
    const line = makeLine("l1", { max_wait_seconds: 60, overflow_queue_id: "l2" });
    const target = makeLine("l2", { skill: "intake", priority: 3, max_waiting: 2 });
    const state = makeState({
      lines: [line, target],
      agents: [makeAgent("a1"), makeAgent("a2", { skills: [{ skill: "intake", proficiency: 5 }], status: "Away" })],
      calls: [queuedCall("c1", line, {
        waiting_since: iso(s(-120)),
        wait_entered_at: iso(s(-50)),
        last_offer_clip_at: iso(s(-40)),
        last_clip_at: iso(s(-40)),
        caller_number: "+14155550111",
      })],
    });
    const moved = tick(state, T0);
    assert.equal(moved.state.calls[0].queue_id, "l2");
    assert.equal(moved.state.calls[0].overflow_count, 1);
    assert.deepEqual(sayClips(moved), ["overflow_notice"]);
    assert.ok(moved.events.some((e) => e.type === "overflowed"));

    const stayClosed = makeState({
      lines: [line, target],
      agents: [makeAgent("a1"), makeAgent("a2", { skills: [{ skill: "intake", proficiency: 5 }], status: "Away" })],
      calls: [queuedCall("c1", line, {
        waiting_since: iso(s(-120)),
        wait_entered_at: iso(s(-50)),
        last_offer_clip_at: iso(s(-61)),
        last_clip_at: iso(s(-61)),
      })],
    });
    stayClosed.lines[1].business_hours = CLOSED;
    const overdue = tick(stayClosed, T0);
    assert.equal(overdue.commands.some((c) => c.callId === "c1"), false);
    assert.deepEqual(overdue.events.filter((e) => e.type === "clip_played"), []);
  });

  withSwitch({ CC_BUSY_LINES: "1", CC_CALLBACKS: "1" }, () => {
    const line = makeLine("l1", { max_wait_seconds: 60, overflow_queue_id: "l2" });
    const target = makeLine("l2", { skill: "intake", priority: 3, max_waiting: 2, business_hours: CLOSED });
    const state = makeState({
      lines: [line, target],
      agents: [makeAgent("a1"), makeAgent("a2", { skills: [{ skill: "intake", proficiency: 5 }], status: "Away" })],
      calls: [queuedCall("c1", line, {
        waiting_since: iso(s(-120)),
        wait_entered_at: iso(s(-50)),
        last_offer_clip_at: iso(s(-61)),
        last_clip_at: iso(s(-61)),
      })],
    });
    const overdue = tick(state, T0);
    assert.deepEqual(sayClips(overdue), ["apology", "callback_offer"]);
  });
});

test("line full with call backs off: line_full then closing, never press-1 words or offers", () => {
  const line = makeLine("l1", { max_waiting: 1 });
  const base = () => makeState({
    lines: [line],
    calls: [queuedCall("c1", line, { caller_number: "+14155550111" }), makeCall("c2", { caller_number: null })],
  });
  withSwitch({ CC_BUSY_LINES: "1", CC_CALLBACKS: "0" }, () => {
    const res = onRouteToLine(base(), { callId: "c2", lineId: "l1", now: T0 });
    assert.deepEqual(sayClips(res), ["line_full", "closing"]);
    assert.doesNotMatch(sayWords(sayClips(res)), /press|call back|type a number/i);
    assert.equal(res.state.calls.find((c) => c.id === "c2").line_result, "line_full");
  });
  withSwitch({ CC_BUSY_LINES: "1", CC_CALLBACKS: "1" }, () => {
    const res = onRouteToLine(base(), { callId: "c2", lineId: "l1", now: T0 });
    assert.deepEqual(sayClips(res), ["line_full", "type_number_offer", "closing"]);
  });
});

test("closed line with call backs off: after_hours then closing, no offer or duplicate callback speech", () => {
  const line = makeLine("l1", { business_hours: CLOSED });
  const base = (callbacks = []) => makeState({ lines: [line], calls: [makeCall()], callbacks });
  withSwitch({ CC_BUSY_LINES: "1", CC_CALLBACKS: "0" }, () => {
    const res = onRouteToLine(base(), { callId: "c1", lineId: "l1", now: T0 });
    assert.deepEqual(sayClips(res), ["after_hours", "closing"]);
    assert.doesNotMatch(sayWords(sayClips(res)), /press|call back|callback/i);
    const dup = onRouteToLine(
      base([cbRow("cb1", "l1", "+14155550123")]),
      { callId: "c1", lineId: "l1", now: T0 },
    );
    assert.deepEqual(sayClips(dup), ["after_hours", "closing"]);
  });
  withSwitch({ CC_BUSY_LINES: "1", CC_CALLBACKS: "1" }, () => {
    const res = onRouteToLine(base(), { callId: "c1", lineId: "l1", now: T0 });
    assert.deepEqual(sayClips(res), ["after_hours", "callback_offer", "closing"]);
    const dup = onRouteToLine(
      base([cbRow("cb1", "l1", "+14155550123")]),
      { callId: "c1", lineId: "l1", now: T0 },
    );
    assert.deepEqual(sayClips(dup), ["after_hours", "callback_already", "closing"]);
  });
});

test("nobody signed in with call backs off: plain no_staff clip for known and hidden callers", () => {
  const line = makeLine("l1");
  const base = (callerNumber) => makeState({
    lines: [line],
    agents: [makeAgent("a1", { signed_in: false })],
    calls: [makeCall("c1", { caller_number: callerNumber })],
  });
  withSwitch({ CC_BUSY_LINES: "1", CC_CALLBACKS: "0" }, () => {
    for (const number of ["+14155550123", null]) {
      const res = onRouteToLine(base(number), { callId: "c1", lineId: "l1", now: T0 });
      assert.deepEqual(res.commands.map((c) => c.type), ["openStream", "hold", "say"]);
      assert.deepEqual(sayClips(res), ["no_staff"]);
      assert.doesNotMatch(sayWords(sayClips(res)), /press|call back|type a number/i);
      assert.equal(res.state.calls[0].state, "queued");
    }
  });
  withSwitch({ CC_BUSY_LINES: "1", CC_CALLBACKS: "1" }, () => {
    const known = onRouteToLine(base("+14155550123"), { callId: "c1", lineId: "l1", now: T0 });
    assert.deepEqual(sayClips(known), ["no_staff_offer"]);
    const hidden = onRouteToLine(base(null), { callId: "c1", lineId: "l1", now: T0 });
    assert.deepEqual(sayClips(hidden), ["no_staff_type_offer"]);
  });
});

test("menu key 4 stays as it is with call backs off, including hidden-caller typing", () => {
  const line = makeLine("l1");
  const queued = () => makeState({
    lines: [line],
    agents: [makeAgent()],
    calls: [queuedCall("c1", line, { caller_number: "+14155550123", wait_entered_at: iso(T0) })],
  });
  const menuKey = (switches, state = queued()) =>
    withSwitch(switches, () => {
      const res = onCallerKey(state, { callId: "c1", digit: "4", now: T0, source: "menu" });
      return {
        callbacks: res.state.callbacks,
        commands: res.commands,
        events: res.events,
      };
    });
  const off = menuKey({ CC_BUSY_LINES: "1", CC_CALLBACKS: "0" });
  const on = menuKey({ CC_BUSY_LINES: "1", CC_CALLBACKS: "1" });
  assert.equal(off.callbacks.length, 1);
  assert.deepEqual(off, on);
  assert.equal(off.callbacks[0].phone, "+14155550123");
  assert.deepEqual(off.commands[0].clips, ["callback_confirm"]);

  withSwitch({ CC_BUSY_LINES: "1", CC_CALLBACKS: "0" }, () => {
    let state = makeState({
      lines: [line],
      agents: [makeAgent()],
      calls: [queuedCall("c1", line, { caller_number: null })],
    });
    const typed = onCallerKey(state, { callId: "c1", digit: "4", now: T0, source: "menu" });
    assert.equal(typed.state.calls[0].typed_menu, true);
    assert.equal(typed.state.calls[0].typed_mode, "entry");
    assert.deepEqual(typed.commands[0].clips, ["type_number_prompt"]);
    state = typed.state;
    for (const digit of "4155550123") {
      state = onCallerKey(state, { callId: "c1", digit, now: T0 + 1000, source: "dtmf" }).state;
    }
    const confirmed = onCallerKey(state, { callId: "c1", digit: "#", now: T0 + 2000, source: "dtmf" });
    assert.equal(confirmed.state.calls[0].typed_mode, "confirm");
    const created = onCallerKey(confirmed.state, {
      callId: "c1", digit: "1", now: T0 + 3000, source: "dtmf",
    });
    assert.equal(created.state.callbacks.length, 1);
    assert.equal(created.state.callbacks[0].phone, "+14155550123");
    assert.equal(created.state.callbacks[0].source, "caller_typed");
    assert.deepEqual(created.commands[0].clips, ["callback_confirm"]);
  });
});

test("waiting key 1/4 and typed entry are ignored with call backs off", () => {
  const line = makeLine("l1");
  withSwitch({ CC_BUSY_LINES: "1", CC_CALLBACKS: "0" }, () => {
    for (const digit of ["1", "4"]) {
      const state = makeState({
        lines: [line],
        agents: [makeAgent()],
        calls: [queuedCall("c1", line)],
      });
      const res = onCallerKey(state, { callId: "c1", digit, now: T0 });
      assert.equal(res.changed, false);
      assert.equal(res.state.callbacks.length, 0);
    }
    const hidden = makeState({
      lines: [line],
      agents: [makeAgent()],
      calls: [queuedCall("c1", line, { caller_number: null })],
    });
    const typed = onCallerKey(hidden, { callId: "c1", digit: "1", now: T0 });
    assert.equal(typed.changed, false);
    assert.equal(typed.state.calls[0].typed_mode ?? null, null);
  });
  withSwitch({ CC_BUSY_LINES: "1", CC_CALLBACKS: "1" }, () => {
    const state = makeState({
      lines: [line],
      agents: [makeAgent()],
      calls: [queuedCall("c1", line)],
    });
    const res = onCallerKey(state, { callId: "c1", digit: "4", now: T0 });
    assert.equal(res.state.callbacks.length, 1);
  });
});

test("call backs off: no callback offers, ranking, ordering, answer timeout, or offer expiry", () => {
  const line = makeLine("l1");
  const readyState = makeState({
    lines: [line],
    agents: [makeAgent()],
    callbacks: [cbRow("cb1", "l1", "+14155550123")],
  });
  withSwitch({ CC_BUSY_LINES: "1", CC_CALLBACKS: "0" }, () => {
    assert.deepEqual(chooseOffers(readyState, T0), []);
    assert.deepEqual(rankEntries(readyState, T0), []);
    const ticked = tick(readyState, T0);
    assert.deepEqual(ticked.offers, []);
    assert.equal(ticked.state.callbacks[0].order_since, iso(T0));

    const unscheduled = structuredClone(readyState);
    unscheduled.callbacks[0].order_since = null;
    const ordered = tick(unscheduled, T0);
    assert.equal(ordered.state.callbacks[0].order_since, null);

    const offered = structuredClone(readyState);
    offered.callbacks[0].offered_agent_id = "a1";
    offered.callbacks[0].offer_expires_at = iso(T0 - 1000);
    const expired = tick(offered, T0);
    assert.equal(expired.state.callbacks[0].offered_agent_id, "a1");
    assert.equal(expired.state.callbacks[0].status, "pending");
    assert.equal(expired.events.some((e) => e.type === "callback_offer_missed"), false);

    const calling = makeState({
      lines: [line],
      agents: [makeAgent("a1", { status: "Busy" })],
      calls: [makeCall("c1", {
        state: "agent_ringing",
        agent_id: "a1",
        callback_id: "cb1",
        answer_deadline: iso(T0 - 1000),
      })],
      callbacks: [cbRow("cb1", "l1", "+14155550123", {
        status: "calling", agent_id: "a1", call_id: "c1", claimed_at: iso(T0 - 60_000),
        attempts: 1, order_since: null,
      })],
    });
    const answered = tick(calling, T0);
    assert.equal(answered.state.calls[0].answer_deadline, iso(T0 - 1000));
    assert.equal(answered.state.callbacks[0].status, "calling");
  });

  withSwitch({ CC_BUSY_LINES: "1", CC_CALLBACKS: "1" }, () => {
    assert.deepEqual(chooseOffers(readyState, T0), [
      { kind: "callback", id: "cb1", lineId: "l1", agentId: "a1" },
    ]);
    assert.deepEqual(rankEntries(readyState, T0).map((e) => e.id), ["cb1"]);
    const unscheduled = structuredClone(readyState);
    unscheduled.callbacks[0].order_since = null;
    assert.equal(tick(unscheduled, T0).state.callbacks[0].order_since, iso(T0));
    const offered = structuredClone(readyState);
    offered.callbacks[0].offered_agent_id = "a1";
    offered.callbacks[0].offer_expires_at = iso(T0 - 1000);
    const expired = tick(offered, T0);
    assert.equal(expired.events.some((e) => e.type === "callback_offer_missed"), true);
    const calling = makeState({
      lines: [line],
      agents: [makeAgent("a1", { status: "Busy" })],
      calls: [makeCall("c1", {
        state: "agent_ringing",
        agent_id: "a1",
        callback_id: "cb1",
        answer_deadline: iso(T0 - 1000),
      })],
      callbacks: [cbRow("cb1", "l1", "+14155550123", {
        status: "calling", agent_id: "a1", call_id: "c1", claimed_at: iso(T0 - 60_000),
        attempts: 1, order_since: null,
      })],
    });
    const answered = tick(calling, T0);
    assert.equal(answered.state.callbacks[0].status, "pending");
    assert.equal(answered.state.callbacks[0].last_error, "no_answer");
  });
});

test("call backs off: callDeadlines has no callback due, offer timeout, or answer timeout", () => {
  const line = makeLine("l1");
  const records = {
    settings: { mode: "demo", softphone: false },
    "queue:l1": line,
    "callback:cb_due": cbRow("cb_due", "l1", "+14155550123", { order_since: null }),
    "callback:cb_offer": cbRow("cb_offer", "l1", "+14155550124", {
      offered_agent_id: "a1", offer_expires_at: iso(T0 + 5000),
    }),
    "call:cb_call": makeCall("cb_call", {
      state: "ivr", callback_id: "cb_offer", answer_deadline: iso(T0 + 5000),
    }),
  };
  const callbackKinds = (env) => withSwitch({ CC_BUSY_LINES: "1", CC_CALLBACKS: env }, () =>
    callDeadlines(records, T0)
      .filter((deadline) => String(deadline.kind).startsWith("callback_"))
      .map((deadline) => deadline.kind)
      .sort(),
  );
  assert.deepEqual(callbackKinds("0"), []);
  assert.deepEqual(callbackKinds("1"), [
    "callback_answer_timeout", "callback_due", "callback_offer_timeout",
  ]);
});
