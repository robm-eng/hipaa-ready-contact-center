import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import {
  CLIPS,
  CLIP_IDS,
  clipWords,
  menuCallbackKeySpeaks,
  DEFAULT_MAX_WAIT_S,
  FIRST_CLIP_DELAY_MS,
  REPEAT_POSITION_MS,
  OFFER_EVERY_MS,
  SKIP_AFTER_DECLINE_MS,
  CALLBACK_RETRY_MS,
  CALLBACK_ANSWER_MS,
  MAX_ATTEMPTS,
  TYPE_SILENCE_MS,
  TYPE_TRIES_MAX,
  rankEntries,
  positionOf,
  chooseOffers,
  setReady,
  offerVariant,
  isNormalUsDigits,
  requestCallback,
  onRouteToLine,
  onCallerKey,
  onTypedDigit,
  tick,
  offerCallback,
  claimCallback,
  declineCallbackOffer,
  onAttempt,
  onAnsweredOutcome,
  reopenFailed,
  onCallAnswered,
  onCallEnded,
  onSayDone,
  onSpokenDone,
  returnToLine,
  enqueueTransferred,
  closeCallback,
  afterHours,
  isAgentSignedIn,
  isBrowserPresent,
  agentHasSkill,
  waitingFor,
  callbackKey,
} from "../lib/lines.mjs";

const T0 = Date.parse("2026-12-24T15:00:00.000Z");
const iso = (ms = T0) => new Date(ms).toISOString();
const s = (sec) => T0 + sec * 1000;
const CLOSED = { days: [], open: "08:00", close: "18:00", timezone: "UTC" };
const OPEN_ALWAYS = { days: [0, 1, 2, 3, 4, 5, 6], open: "00:00", close: "23:59", timezone: "UTC" };

function makeLine(id, skill, overrides = {}) {
  return {
    id,
    name: id,
    skill,
    priority: 0,
    max_wait_seconds: 600,
    max_waiting: null,
    overflow_queue_id: null,
    business_hours: null,
    ...overrides,
  };
}

function makeAgent(id, skills, overrides = {}) {
  const map = Array.isArray(skills)
    ? skills
    : Object.entries(skills ?? {}).map(([skill, proficiency]) => ({ skill, proficiency }));
  return {
    id,
    display_name: id,
    status: "Available",
    signed_in: true,
    browser_present: true,
    active: true,
    skills: map.map((entry) =>
      typeof entry === "string" ? { skill: entry, proficiency: 5 } : entry,
    ),
    ready_since: iso(T0),
    ...overrides,
  };
}

function makeCall(id, overrides = {}) {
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
  const t = overrides.waiting_since ?? overrides.created_at ?? iso(T0);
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
    waiting_since: t,
    wait_entered_at: overrides.wait_entered_at ?? t,
    last_offer_clip_at: null,
    last_clip_at: null,
    last_position: null,
    overflow_count: 0,
    created_at: t,
    ...overrides,
  };
}

function makeState({ lines, agents, calls = [], callbacks = [], presence } = {}) {
  const state = {
    lines: structuredClone(lines ?? [makeLine("l1", "triage", { priority: 8 })]),
    agents: structuredClone(agents ?? [makeAgent("a1", ["triage"])]),
    calls: structuredClone(calls),
    callbacks: structuredClone(callbacks),
  };
  if (presence !== undefined) state.presence = presence;
  return state;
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

test("isNormalUsDigits accepts normal US numbers and refuses emergency/premium/short", () => {
  assert.equal(isNormalUsDigits("4155550123"), "+14155550123");
  assert.equal(isNormalUsDigits("14155550123"), "+14155550123");
  for (const bad of [
    "911",
    "411",
    "9005550123",
    "9765550123",
    "4159760123",
    "0155550123",
    "1155550123",
    "4150550123",
    "4151550123",
    "415555012",
    "41555501234",
    "41555501ab",
  ]) {
    assert.equal(isNormalUsDigits(bad), null, bad);
  }
  assert.equal(isNormalUsDigits(undefined), null);
});

test("isAgentSignedIn and isBrowserPresent shapes", () => {
  const state = makeState();
  assert.equal(isAgentSignedIn(state, { status: "Available" }), true);
  assert.equal(isAgentSignedIn(state, { status: "Offline" }), false);
  assert.equal(isAgentSignedIn(state, { signed_in: false, status: "Available" }), false);
  assert.equal(isAgentSignedIn(state, { active: false, status: "Available" }), false);
  assert.equal(isBrowserPresent(state, { browser_present: true }, T0), true);
  assert.equal(isBrowserPresent(state, { browser_present: false }, T0), false);
  assert.equal(isBrowserPresent(state, {}, T0), false);
  const withPresence = makeState({
    presence: { a1: { present: true, last_seen_ms: T0 - 1000 } },
  });
  assert.equal(isBrowserPresent(withPresence, { id: "a1" }, T0), true);
  assert.equal(isBrowserPresent(withPresence, { id: "a1" }, T0 + 61000), false);
  assert.equal(
    isBrowserPresent(
      makeState({ presence: { a1: { present: true, ready: true, mic: "denied" } } }),
      { id: "a1" },
      T0,
    ),
    false,
  );
  assert.equal(agentHasSkill({ skills: [{ skill: "triage", proficiency: 1 }] }, "triage"), true);
  assert.equal(agentHasSkill({ skills: ["triage"] }, "triage"), true);
  assert.equal(agentHasSkill({ skills: [] }, "triage"), false);
});

// ---------------------------------------------------------------------------
// Route to line: open, full, closed, no staff, after hours

test("onRouteToLine open line with staff queues, opens stream, holds, and emits entered_line", () => {
  const state = makeState({
    lines: [makeLine("l1", "triage", { priority: 8 })],
    agents: [makeAgent("a1", ["triage"])],
    calls: [makeCall("c1")],
  });
  const res = onRouteToLine(state, { callId: "c1", lineId: "l1", now: T0 });
  assert.equal(res.changed, true);
  const call = res.state.calls[0];
  assert.equal(call.state, "queued");
  assert.equal(call.queue_id, "l1");
  assert.equal(call.line_id, "l1");
  assert.equal(call.skill, "triage");
  assert.equal(call.priority, 8);
  assert.equal(call.waiting_since, iso(T0));
  assert.equal(call.wait_entered_at, iso(T0));
  assert.equal(call.last_offer_clip_at, null);
  assert.equal(call.last_clip_at, null);
  assert.equal(call.typed_mode, null);
  assert.deepEqual(
    res.commands.map((c) => c.type),
    ["openStream", "hold"],
  );
  assert.ok(res.events.some((e) => e.type === "entered_line"));
  assert.ok(res.changes.some((c) => c.kind === "call" && c.id === "c1"));
});

test("onRouteToLine closed line plays after_hours, offer variant, closing, no entry or hangup yet", () => {
  const state = makeState({
    lines: [makeLine("l1", "triage", { business_hours: CLOSED })],
    calls: [makeCall("c1")],
  });
  const res = onRouteToLine(state, { callId: "c1", lineId: "l1", now: T0 });
  const call = res.state.calls[0];
  assert.equal(call.queue_id, null);
  assert.equal(call.line_id, "l1");
  assert.equal(call.line_result, "line_closed");
  assert.equal(call.close_after_clips, true);
  assert.equal(call.say_active, true);
  assert.deepEqual(
    res.commands.map((c) => c.type),
    ["openStream", "hold", "say"],
  );
  assert.deepEqual(res.commands[2].clips, ["after_hours", "callback_offer", "closing"]);
  assert.equal(waitingFor(res.state, "l1"), 0);
  assert.ok(res.events.some((e) => e.type === "line_closed"));
  const done = onSayDone(res.state, { callId: "c1", reason: "ended", now: s(1) });
  assert.equal(done.commands[0].type, "hangup");
  assert.equal(done.state.calls[0].close_after_clips, false);
});

test("onRouteToLine full line uses line_full and hidden callers hear type_number_offer", () => {
  const line = makeLine("l1", "triage", { max_waiting: 1 });
  const state = makeState({
    lines: [line],
    calls: [
      queuedCall("c1", line, { caller_number: "+14155550111" }),
      makeCall("c2", { caller_number: null }),
    ],
  });
  const res = onRouteToLine(state, { callId: "c2", lineId: "l1", now: T0 });
  const call = res.state.calls.find((c) => c.id === "c2");
  assert.equal(call.queue_id, null);
  assert.equal(call.line_result, "line_full");
  assert.equal(call.close_after_clips, true);
  assert.deepEqual(res.commands[2].clips, ["line_full", "type_number_offer", "closing"]);
  assert.equal(waitingFor(res.state, "l1"), 1);
});

test("onRouteToLine closed duplicate existing callback uses callback_already variant", () => {
  const line = makeLine("l1", "triage", { business_hours: CLOSED });
  const state = makeState({
    lines: [line],
    calls: [makeCall("c1", { caller_number: "+14155550123" })],
    callbacks: [cbRow("cb1", "l1", "+14155550123")],
  });
  const res = onRouteToLine(state, { callId: "c1", lineId: "l1", now: T0 });
  assert.deepEqual(res.commands[2].clips, ["after_hours", "callback_already", "closing"]);
});

test("onRouteToLine no staff signed in plays no_staff_offer or no_staff_type_offer then enters line", () => {
  const line = makeLine("l1", "triage");
  const state = makeState({
    lines: [line],
    agents: [makeAgent("a1", ["triage"], { signed_in: false })],
    calls: [makeCall("c1")],
  });
  const res = onRouteToLine(state, { callId: "c1", lineId: "l1", now: T0 });
  const call = res.state.calls[0];
  assert.equal(call.state, "queued");
  assert.equal(call.queue_id, "l1");
  assert.deepEqual(res.commands[2].clips, ["no_staff_offer"]);
  assert.equal(call.say_active, true);
  assert.ok(res.events.some((e) => e.type === "entered_line"));

  const hiddenState = makeState({
    lines: [line],
    agents: [],
    calls: [makeCall("c2", { caller_number: null })],
  });
  const hidden = onRouteToLine(hiddenState, { callId: "c2", lineId: "l1", now: T0 });
  assert.deepEqual(hidden.commands[2].clips, ["no_staff_type_offer"]);
  assert.equal(hidden.state.calls[0].queue_id, "l1");
});

test("afterHours is the same closed path even when the line hours are open", () => {
  const line = makeLine("l1", "triage", { business_hours: OPEN_ALWAYS });
  const state = makeState({ lines: [line], calls: [makeCall("c1")] });
  const res = afterHours(state, { callId: "c1", lineId: "l1", now: T0 });
  assert.deepEqual(res.commands.map((c) => c.type), ["openStream", "hold", "say"]);
  assert.deepEqual(res.commands[2].clips, ["after_hours", "callback_offer", "closing"]);
  assert.equal(res.state.calls[0].queue_id, null);
  assert.equal(res.state.calls[0].close_after_clips, true);
  assert.equal(res.state.calls[0].line_id, "l1");
});

test("after-hours menu already said closed, so a closed route does not say the closed line twice", () => {
  const line = makeLine("l1", "triage", { business_hours: CLOSED });
  const state = makeState({
    lines: [line],
    calls: [makeCall("c1", { after_hours: true })],
  });
  const res = onRouteToLine(state, { callId: "c1", lineId: "l1", now: T0 });
  assert.equal(res.state.calls[0].line_result, "line_closed");
  assert.deepEqual(res.commands[2].clips, ["callback_offer", "closing"]);
  assert.equal(
    res.commands[2].clips.some((id) => CLIPS[id].toLowerCase().includes("closed")),
    false,
    "the closed sentence is not repeated after the after-hours menu",
  );

  const hidden = onRouteToLine(
    makeState({
      lines: [line],
      calls: [makeCall("c1", { after_hours: true, caller_number: null })],
    }),
    { callId: "c1", lineId: "l1", now: T0 },
  );
  assert.deepEqual(hidden.commands[2].clips, ["type_number_offer", "closing"]);

  // The direct after-hours path (no menu announcement happened) still says it.
  const direct = afterHours(
    makeState({ lines: [line], calls: [makeCall("c1")] }),
    { callId: "c1", lineId: "l1", now: T0 },
  );
  assert.deepEqual(direct.commands[2].clips, ["after_hours", "callback_offer", "closing"]);
});

test("route announce false keeps stream and line state but leaves route speech to the callback key", () => {
  const closedLine = makeLine("l1", "triage", { business_hours: CLOSED });
  const closed = onRouteToLine(
    makeState({ lines: [closedLine], calls: [makeCall("c1")] }),
    { callId: "c1", lineId: "l1", now: T0, announce: false },
  );
  assert.deepEqual(closed.commands.map((c) => c.type), ["openStream", "hold"]);
  assert.equal(closed.state.calls[0].line_id, "l1");
  assert.equal(closed.state.calls[0].line_result, "line_closed");
  assert.equal(closed.state.calls[0].queue_id, null);
  assert.equal(closed.events.some((e) => e.type === "line_closed"), true);
  assert.equal(closed.events.some((e) => e.type === "clip_played"), false);
  const confirmed = onCallerKey(closed.state, { callId: "c1", digit: "4", now: s(1) });
  assert.deepEqual(confirmed.commands.map((c) => c.clips ?? c.type), [["callback_confirm"]]);

  const fullLine = makeLine("l1", "triage", { max_waiting: 0 });
  const full = onRouteToLine(
    makeState({ lines: [fullLine], calls: [makeCall("c2")] }),
    { callId: "c2", lineId: "l1", now: T0, announce: false },
  );
  assert.deepEqual(full.commands.map((c) => c.type), ["openStream", "hold"]);
  assert.equal(full.state.calls[0].line_result, "line_full");
  assert.equal(full.events.some((e) => e.type === "clip_played"), false);

  const noStaff = onRouteToLine(
    makeState({
      lines: [makeLine("l1", "triage")],
      agents: [makeAgent("a1", ["triage"], { signed_in: false })],
      calls: [makeCall("c3")],
    }),
    { callId: "c3", lineId: "l1", now: T0, announce: false },
  );
  assert.deepEqual(noStaff.commands.map((c) => c.type), ["openStream", "hold"]);
  assert.equal(noStaff.state.calls[0].state, "queued");
  assert.equal(noStaff.state.calls[0].queue_id, "l1");
  assert.equal(noStaff.events.some((e) => e.type === "entered_line"), true);
  assert.equal(noStaff.events.some((e) => e.type === "clip_played"), false);
});

test("menuCallbackKeySpeaks tells which menu key 4 callers speak for themselves", () => {
  assert.equal(menuCallbackKeySpeaks(makeCall("c1")), true);
  assert.equal(menuCallbackKeySpeaks(makeCall("c1", { caller_number: null })), true);
  assert.equal(menuCallbackKeySpeaks(makeCall("c1", { caller_number: "anonymous" })), true);
  assert.equal(menuCallbackKeySpeaks(makeCall("c1", { caller_number: "+14155550123" })), true);
  assert.equal(menuCallbackKeySpeaks(makeCall("c1", { caller_number: "+19005550123" })), false);
  assert.equal(menuCallbackKeySpeaks(null), false);
  assert.equal(CLIP_IDS.includes("after_hours"), true);
  assert.equal(clipWords("after_hours"), CLIPS.after_hours);
});

// ---------------------------------------------------------------------------
// Caller keys, callback request, duplicate asks, closing keys, hidden typing

test("onCallerKey digit 1 on an E.164 caller creates callback, leaves line, and says confirm in one change", () => {
  const line = makeLine("l1", "triage");
  const state = makeState({
    lines: [line],
    calls: [queuedCall("c1", line, { waiting_since: iso(T0), wait_entered_at: iso(T0) })],
  });
  const res = onCallerKey(state, { callId: "c1", digit: "1", now: T0 });
  assert.equal(res.changed, true);
  const cb = res.state.callbacks[0];
  assert.equal(cb.status, "pending");
  assert.equal(cb.phone, "+14155550123");
  assert.equal(cb.queue_id, "l1");
  assert.equal(cb.source, "caller_id");
  assert.equal(cb.source_call_id, "c1");
  const call = res.state.calls[0];
  assert.equal(call.state, "queued");
  assert.equal(call.queue_id, null);
  assert.equal(call.line_id, "l1");
  assert.equal(call.callback_id, cb.id);
  assert.equal(call.disposition, "Callback requested");
  assert.equal(call.close_after_clips, true);
  assert.equal(call.say_active, true);
  assert.deepEqual(res.commands, [{ type: "say", callId: "c1", clips: ["callback_confirm"] }]);
  assert.ok(res.events.some((e) => e.type === "callback_created"));
  assert.ok(res.changes.some((c) => c.kind === "callback" && c.id === cb.id));
  assert.ok(res.changes.some((c) => c.kind === "call" && c.id === "c1"));
  const done = onSayDone(res.state, { callId: "c1", reason: "ended", now: s(2) });
  assert.equal(done.commands[0].type, "hangup");
  assert.equal(done.state.calls[0].close_after_clips, false);
});

test("onCallerKey digit 4 works like digit 1; other digits are ignored", () => {
  const line = makeLine("l1", "triage");
  const state = makeState({ lines: [line], calls: [queuedCall("c1", line)] });
  const ignored = onCallerKey(state, { callId: "c1", digit: "7", now: T0 });
  assert.equal(ignored.changed, false);
  assert.equal(ignored.state.callbacks.length, 0);
  const four = onCallerKey(state, { callId: "c1", digit: "4", now: T0 });
  assert.equal(four.changed, true);
  assert.equal(four.state.callbacks.length, 1);
  assert.deepEqual(four.commands[0].clips, ["callback_confirm"]);
});

test("onCallerKey duplicate in line: first press says callback_already, second asks hangup, never hangs up", () => {
  const line = makeLine("l1", "triage");
  const state = makeState({
    lines: [line],
    calls: [queuedCall("c1", line)],
    callbacks: [cbRow("cb1", "l1", "+14155550123")],
  });
  const first = onCallerKey(state, { callId: "c1", digit: "1", now: T0 });
  assert.deepEqual(first.commands[0].clips, ["callback_already"]);
  assert.equal(first.state.calls[0].told_duplicate, true);
  assert.equal(first.state.calls[0].state, "queued");
  assert.equal(first.state.calls[0].queue_id, "l1");
  assert.equal(first.state.callbacks.length, 1);
  assert.equal(first.state.callbacks[0].asked_count, 2);
  assert.ok(first.events.some((e) => e.type === "callback_duplicate"));
  assert.equal(first.commands.some((c) => c.type === "hangup"), false);

  const second = onCallerKey(first.state, { callId: "c1", digit: "1", now: s(1) });
  assert.deepEqual(second.commands[0].clips, ["callback_hangup_ask"]);
  assert.equal(second.state.calls[0].state, "queued");
  assert.equal(second.state.callbacks[0].asked_count, 3);
  assert.equal(second.commands.some((c) => c.type === "hangup"), false);
  assert.ok(!second.state.calls[0].close_after_clips);
});

test("closed/full closing clips: key cuts list, E.164 callback confirms then hangs up, duplicate gets already+closing", () => {
  const line = makeLine("l1", "triage", { business_hours: CLOSED });
  const state = makeState({
    lines: [line],
    calls: [makeCall("c1")],
    callbacks: [],
  });
  const routed = onRouteToLine(state, { callId: "c1", lineId: "l1", now: T0 });
  const pressed = onCallerKey(routed.state, { callId: "c1", digit: "1", now: s(1) });
  assert.equal(pressed.state.callbacks.length, 1);
  assert.deepEqual(pressed.commands[0].clips, ["callback_confirm"]);
  assert.equal(pressed.state.calls[0].close_after_clips, true);
  const hung = onSayDone(pressed.state, { callId: "c1", reason: "ended", now: s(3) });
  assert.equal(hung.commands[0].type, "hangup");
  assert.equal(hung.state.calls[0].queue_id, null);

  const dupState = makeState({
    lines: [line],
    calls: [makeCall("c1")],
    callbacks: [cbRow("cb1", "l1", "+14155550123")],
  });
  const dupRouted = onRouteToLine(dupState, { callId: "c1", lineId: "l1", now: T0 });
  assert.deepEqual(dupRouted.commands[2].clips, ["after_hours", "callback_already", "closing"]);
  const dupPressed = onCallerKey(dupRouted.state, { callId: "c1", digit: "1", now: s(1) });
  assert.deepEqual(dupPressed.commands[0].clips, ["callback_already", "closing"]);
  assert.equal(dupPressed.state.calls[0].close_after_clips, true);
  assert.equal(dupPressed.state.callbacks[0].asked_count, 2);
  const dupDone = onSayDone(dupPressed.state, { callId: "c1", reason: "ended", now: s(2) });
  assert.equal(dupDone.commands[0].type, "hangup");
});

test("hidden caller pressing 1 during closed clips starts typing with typed_closing and cuts closing", () => {
  const line = makeLine("l1", "triage", { business_hours: CLOSED });
  const state = makeState({
    lines: [line],
    calls: [makeCall("c1", { caller_number: null })],
  });
  const routed = onRouteToLine(state, { callId: "c1", lineId: "l1", now: T0 });
  assert.deepEqual(routed.commands[2].clips, ["after_hours", "type_number_offer", "closing"]);
  const pressed = onCallerKey(routed.state, { callId: "c1", digit: "4", now: s(1) });
  const call = pressed.state.calls[0];
  assert.equal(call.typed_mode, "entry");
  assert.equal(call.typed_digits, "");
  assert.equal(call.typed_tries, 1);
  assert.equal(call.typed_closing, true);
  assert.equal(call.close_after_clips, false);
  assert.equal(call.typed_deadline, iso(s(1) + TYPE_SILENCE_MS));
  assert.deepEqual(pressed.commands[0].clips, ["type_number_prompt"]);
});

test("hidden caller starts typing in line, keeps place, and valid 10 or 1+10 digit entry reads back digits", () => {
  const line = makeLine("l1", "triage");
  const state = makeState({
    lines: [line],
    calls: [queuedCall("c1", line, { caller_number: null })],
  });
  const started = onCallerKey(state, { callId: "c1", digit: "1", now: T0 });
  let call = started.state.calls[0];
  assert.equal(call.typed_mode, "entry");
  assert.equal(call.typed_closing, false);
  assert.equal(call.queue_id, "l1");
  assert.equal(call.waiting_since, iso(T0));
  const promptDone = onSayDone(started.state, { callId: "c1", reason: "ended", now: s(1) });
  assert.equal(promptDone.state.calls[0].typed_deadline, iso(s(9)));

  let cursor = promptDone.state;
  for (const digit of "4155550123") {
    cursor = onTypedDigit(cursor, { callId: "c1", digit, now: s(2) }).state;
  }
  assert.equal(cursor.calls[0].typed_digits, "4155550123");
  const star = onTypedDigit(cursor, { callId: "c1", digit: "*", now: s(3) });
  assert.equal(star.changed, false);
  const validated = onTypedDigit(cursor, { callId: "c1", digit: "#", now: s(3) });
  call = validated.state.calls[0];
  assert.equal(call.typed_mode, "confirm");
  assert.equal(call.typed_digits, "4155550123");
  assert.deepEqual(validated.commands[0].clips, [
    "4", "1", "5", "5", "5", "5", "0", "1", "2", "3", "callback_confirm_prompt",
  ]);

  const leadOne = onTypedDigit(
    cursor,
    { callId: "c1", digit: "#", now: s(3) },
  );
  assert.equal(leadOne.state.calls[0].typed_digits, "4155550123");
  let withOne = started.state;
  for (const digit of "14155550123") {
    withOne = onTypedDigit(withOne, { callId: "c1", digit, now: s(2) }).state;
  }
  const validatedOne = onTypedDigit(withOne, { callId: "c1", digit: "#", now: s(3) });
  assert.equal(validatedOne.state.calls[0].typed_digits, "4155550123");
  assert.equal(validatedOne.state.calls[0].typed_mode, "confirm");

  const accepted = onTypedDigit(validated.state, { callId: "c1", digit: "1", now: s(4) });
  const cb = accepted.state.callbacks[0];
  assert.equal(cb.phone, "+14155550123");
  assert.equal(cb.source, "caller_typed");
  assert.equal(cb.source_call_id, "c1");
  assert.equal(accepted.state.calls[0].typed_mode, null);
  assert.ok(accepted.changes.some((c) => c.kind === "call" && c.id === "c1"));
  assert.ok(accepted.changes.some((c) => c.kind === "callback" && c.id === cb.id));
  assert.equal(accepted.state.calls[0].disposition, "Callback requested");
  assert.deepEqual(accepted.commands[0].clips, ["callback_confirm"]);
  assert.equal(accepted.events[0].source, "caller_typed");
});

test("hidden typing refuses 911, 900, 976 exchange, N11 and short numbers, never reads back or saves", () => {
  const line = makeLine("l1", "triage");
  const base = makeState({
    lines: [line],
    calls: [queuedCall("c1", line, { caller_number: null })],
  });
  const started = onCallerKey(base, { callId: "c1", digit: "1", now: T0 });
  for (const digits of ["911", "9005550123", "4159760123", "4115550123", "41555501", "415555012345"]) {
    let cursor = started.state;
    if (digits.length > 11) {
      // extra digits beyond 11 are ignored; check buffer stays max 11 and invalid
      for (const d of digits) cursor = onTypedDigit(cursor, { callId: "c1", digit: d, now: s(1) }).state;
      assert.equal(String(cursor.calls[0].typed_digits).length, 11);
      assert.equal(cursor.callbacks.length, 0);
      continue;
    }
    for (const d of digits) cursor = onTypedDigit(cursor, { callId: "c1", digit: d, now: s(1) }).state;
    const result = onTypedDigit(cursor, { callId: "c1", digit: "#", now: s(2) });
    assert.equal(result.commands.some((c) => c.type === "say" && c.clips.includes("callback_confirm")), false, digits);
    assert.equal(result.state.callbacks.length, 0, digits);
    if (result.state.calls[0].typed_mode === "entry") {
      assert.deepEqual(result.commands[0].clips, ["number_not_ok", "type_number_prompt"], digits);
      assert.equal(result.state.calls[0].typed_tries, 2, digits);
    } else {
      // the last bad try in line returns to hold with place kept
      assert.equal(result.state.calls[0].typed_mode, null);
      assert.deepEqual(result.commands[0].clips, ["number_not_ok"]);
      assert.equal(result.state.calls[0].queue_id, "l1");
    }
  }
});

test("hidden typing key 2 uses a try, second key 2 ends typing and returns to hold with place kept", () => {
  const line = makeLine("l1", "triage");
  const base = makeState({
    lines: [line],
    calls: [queuedCall("c1", line, { caller_number: null })],
  });
  let state = onCallerKey(base, { callId: "c1", digit: "1", now: T0 }).state;
  for (const d of "4155550123") state = onTypedDigit(state, { callId: "c1", digit: d, now: s(1) }).state;
  state = onTypedDigit(state, { callId: "c1", digit: "#", now: s(2) }).state;
  const retry = onTypedDigit(state, { callId: "c1", digit: "2", now: s(3) });
  let call = retry.state.calls[0];
  assert.equal(call.typed_mode, "entry");
  assert.equal(call.typed_tries, 2);
  assert.equal(call.typed_digits, "");
  assert.deepEqual(retry.commands[0].clips, ["type_number_prompt"]);
  assert.equal(call.queue_id, "l1");

  state = retry.state;
  for (const d of "4155550123") state = onTypedDigit(state, { callId: "c1", digit: d, now: s(4) }).state;
  state = onTypedDigit(state, { callId: "c1", digit: "#", now: s(5) }).state;
  const ended = onTypedDigit(state, { callId: "c1", digit: "2", now: s(6) });
  call = ended.state.calls[0];
  assert.equal(call.typed_mode, null);
  assert.equal(call.typed_digits, "");
  assert.equal(call.typed_closing, false);
  assert.equal(call.queue_id, "l1");
  assert.equal(call.waiting_since, iso(T0));
  assert.equal(call.last_offer_clip_at, iso(s(6)));
  assert.equal(ended.state.callbacks.length, 0);
});

test("typed closing failures and accept: two tries, confirm then hangup, or closing then hangup", () => {
  const line = makeLine("l1", "triage", { business_hours: CLOSED });
  const base = makeState({ lines: [line], calls: [makeCall("c1", { caller_number: null })] });
  const routed = onRouteToLine(base, { callId: "c1", lineId: "l1", now: T0 });
  let state = onCallerKey(routed.state, { callId: "c1", digit: "1", now: s(1) }).state;
  assert.equal(state.calls[0].typed_closing, true);

  // First failed try (bad number 911)
  for (const d of "911") state = onTypedDigit(state, { callId: "c1", digit: d, now: s(2) }).state;
  let res = onTypedDigit(state, { callId: "c1", digit: "#", now: s(3) });
  assert.deepEqual(res.commands[0].clips, ["number_not_ok", "type_number_prompt"]);
  assert.equal(res.state.calls[0].typed_tries, 2);
  state = res.state;

  // Second failed try ends typing and plays closing, then hangup on say done
  for (const d of "411") state = onTypedDigit(state, { callId: "c1", digit: d, now: s(4) }).state;
  res = onTypedDigit(state, { callId: "c1", digit: "#", now: s(5) });
  assert.deepEqual(res.commands[0].clips, ["number_not_ok", "closing"]);
  assert.equal(res.state.calls[0].typed_mode, null);
  assert.equal(res.state.calls[0].close_after_clips, true);
  const done = onSayDone(res.state, { callId: "c1", reason: "ended", now: s(6) });
  assert.equal(done.commands[0].type, "hangup");

  // Accept path during closing
  let acceptState = onCallerKey(routed.state, { callId: "c1", digit: "1", now: s(1) }).state;
  for (const d of "4155550123") acceptState = onTypedDigit(acceptState, { callId: "c1", digit: d, now: s(2) }).state;
  acceptState = onTypedDigit(acceptState, { callId: "c1", digit: "#", now: s(3) }).state;
  const accept = onTypedDigit(acceptState, { callId: "c1", digit: "1", now: s(4) });
  assert.deepEqual(accept.commands[0].clips, ["callback_confirm"]);
  assert.equal(accept.state.calls[0].close_after_clips, true);
  const hung = onSayDone(accept.state, { callId: "c1", reason: "ended", now: s(6) });
  assert.equal(hung.commands[0].type, "hangup");
  assert.equal(hung.state.calls[0].queue_id, null);
});

test("typed duplicate at # plays callback_already, increments asked_count, no second row; closing adds closing", () => {
  const line = makeLine("l1", "triage");
  const base = makeState({
    lines: [line],
    calls: [queuedCall("c1", line, { caller_number: null })],
    callbacks: [cbRow("cb1", "l1", "+14155550123")],
  });
  let state = onCallerKey(base, { callId: "c1", digit: "1", now: T0 }).state;
  for (const d of "4155550123") state = onTypedDigit(state, { callId: "c1", digit: d, now: s(1) }).state;
  const dup = onTypedDigit(state, { callId: "c1", digit: "#", now: s(2) });
  assert.deepEqual(dup.commands[0].clips, ["callback_already"]);
  assert.equal(dup.state.callbacks.length, 1);
  assert.equal(dup.state.callbacks[0].asked_count, 2);
  assert.equal(dup.state.calls[0].typed_mode, null);
  assert.equal(dup.state.calls[0].queue_id, "l1");
  assert.equal(dup.state.calls[0].close_after_clips, false);
  assert.ok(dup.events.some((e) => e.type === "callback_duplicate"));

  const closedLine = makeLine("l1", "triage", { business_hours: CLOSED });
  const closedBase = makeState({
    lines: [closedLine],
    calls: [makeCall("c2", { caller_number: null })],
    callbacks: [cbRow("cb2", "l1", "+14155550123")],
  });
  let closed = onRouteToLine(closedBase, { callId: "c2", lineId: "l1", now: T0 }).state;
  closed = onCallerKey(closed, { callId: "c2", digit: "1", now: s(1) }).state;
  for (const d of "4155550123") closed = onTypedDigit(closed, { callId: "c2", digit: d, now: s(2) }).state;
  const closedDup = onTypedDigit(closed, { callId: "c2", digit: "#", now: s(3) });
  assert.deepEqual(closedDup.commands[0].clips, ["callback_already", "closing"]);
  assert.equal(closedDup.state.calls.find((c) => c.id === "c2").close_after_clips, true);
  const done = onSayDone(closedDup.state, { callId: "c2", reason: "ended", now: s(4) });
  assert.equal(done.commands[0].type, "hangup");
});

test("tick silence handling: 8 s starts try 2, second silence endTyping; say_active pauses and onSayDone extends deadline", () => {
  const line = makeLine("l1", "triage");
  const base = makeState({
    lines: [line],
    calls: [queuedCall("c1", line, { caller_number: null })],
  });
  let state = onCallerKey(base, { callId: "c1", digit: "1", now: T0 }).state;
  // Prompt still playing: say_active blocks silence timeout even past deadline
  state = onSayDone(state, { callId: "c1", reason: "ended", now: s(2) }).state;
  assert.equal(state.calls[0].typed_deadline, iso(s(10)));
  const early = tick(state, s(9));
  assert.equal(early.changed, false);
  const silenceOne = tick(state, s(10));
  assert.equal(silenceOne.changed, true);
  assert.equal(silenceOne.state.calls[0].typed_tries, 2);
  assert.deepEqual(silenceOne.commands[0].clips, ["type_number_prompt"]);
  // say_active pauses second timeout until prompt ends at s(12), then deadline s(20)
  const paused = tick(silenceOne.state, s(15));
  assert.equal(paused.changed, false);
  const afterPrompt = onSayDone(silenceOne.state, { callId: "c1", reason: "ended", now: s(12) });
  assert.equal(afterPrompt.state.calls[0].typed_deadline, iso(s(20)));
  const silenceTwo = tick(afterPrompt.state, s(20));
  assert.equal(silenceTwo.changed, true);
  const call = silenceTwo.state.calls[0];
  assert.equal(call.typed_mode, null);
  assert.equal(call.queue_id, "l1");
  assert.equal(call.waiting_since, iso(T0));
  assert.equal(call.last_offer_clip_at, iso(s(20)));
  assert.equal(silenceTwo.state.callbacks.length, 0);
});

test("say active deadline rule: onSayDone sets typed_deadline to max(existing, now + 8 s)", () => {
  const line = makeLine("l1", "triage");
  const base = makeState({
    lines: [line],
    calls: [queuedCall("c1", line, { caller_number: null })],
  });
  let state = onCallerKey(base, { callId: "c1", digit: "1", now: T0 }).state;
  state = onSayDone(state, { callId: "c1", reason: "ended", now: s(1) }).state;
  assert.equal(state.calls[0].typed_deadline, iso(s(9)));
  // Reading in the future does not shorten the deadline
  const later = onSayDone(state, { callId: "c1", reason: "cut", now: T0 });
  assert.equal(later.state.calls[0].typed_deadline, iso(s(9)));
});

// ---------------------------------------------------------------------------
// requestCallback, ranking, position, offers, setReady, offerVariant

test("requestCallback validates, deduplicates by last 10 digits + line, schedules, and separates lines", () => {
  const lines = [makeLine("l1", "triage"), makeLine("l2", "triage")];
  const state = makeState({ lines });
  assert.equal(
    requestCallback(state, { phone: "12345", lineId: "l1", now: T0 }).refused,
    "no_number",
  );
  assert.equal(
    requestCallback(state, { phone: "+19115550123", lineId: "l1", now: T0 }).refused,
    "not_normal_us",
  );
  assert.equal(
    requestCallback(state, { phone: "+19005550123", lineId: "l1", now: T0 }).refused,
    "not_normal_us",
  );
  assert.equal(
    requestCallback(state, { phone: "+14159760123", lineId: "l1", now: T0 }).refused,
    "not_normal_us",
  );
  const created = requestCallback(state, {
    phone: "+14155550123",
    lineId: "l1",
    source: "staff",
    scheduledAt: s(300),
    now: T0,
  });
  assert.equal(created.changed, true);
  assert.equal(created.callback.status, "pending");
  assert.equal(created.callback.order_since, null);
  assert.equal(created.callback.next_try_at, null);
  assert.equal(created.callback.attempts, 0);
  assert.equal(created.callback.asked_count, 1);
  assert.equal(created.callback.scheduled_at, iso(s(300)));
  assert.equal(created.callback.waiting_since, iso(T0));

  const dup2 = requestCallback(created.state, {
    phone: "+14155550123",
    lineId: "l1",
    now: s(1),
  });
  assert.equal(dup2.duplicate, true);
  assert.equal(dup2.state.callbacks.length, 1);
  assert.equal(dup2.state.callbacks[0].asked_count, 2);
  const otherLine = requestCallback(dup2.state, {
    phone: "+14155550123",
    lineId: "l2",
    now: s(2),
  });
  assert.equal(otherLine.duplicate, undefined);
  assert.equal(otherLine.state.callbacks.length, 2);
  assert.equal(callbackKey("+14155550123", "l1"), "4155550123|l1");

  const openNow = requestCallback(state, {
    phone: "+14155550124",
    lineId: "l1",
    now: T0,
  });
  assert.equal(openNow.callback.order_since, iso(T0));
});

test("rankEntries: overdue first by clock, then priority desc, clock asc, askedAt, id; callbacks gated", () => {
  const lineA = makeLine("la", "triage", { priority: 8, max_wait_seconds: 60 });
  const lineB = makeLine("lb", "intake", { priority: 3, max_wait_seconds: 60 });
  const state = makeState({
    lines: [lineA, lineB],
    agents: [makeAgent("a1", { triage: 5, intake: 3 })],
    calls: [
      queuedCall("c_pre", lineB, { waiting_since: iso(s(10)), wait_entered_at: iso(s(10)) }),
      queuedCall("c_od", lineB, { waiting_since: iso(s(-200)), wait_entered_at: iso(s(-200)) }),
      queuedCall("c_high", lineA, { waiting_since: iso(s(5)), wait_entered_at: iso(s(5)) }),
      queuedCall("c_off", lineA, {
        waiting_since: iso(s(0)),
        wait_entered_at: iso(s(0)),
        offered_agent_id: "a1",
      }),
    ],
    callbacks: [
      cbRow("cb_due", "la", "+14155550199", { order_since: iso(s(1)) }),
      cbRow("cb_future", "la", "+14155550198", { order_since: iso(s(1)), scheduled_at: iso(s(500)) }),
      cbRow("cb_try", "la", "+14155550197", { order_since: iso(s(1)), next_try_at: iso(s(500)) }),
      cbRow("cb_null", "la", "+14155550196", { order_since: null }),
      cbRow("cb_offered", "la", "+14155550195", { order_since: iso(s(1)), offered_agent_id: "a1", offer_expires_at: iso(s(25)) }),
    ],
  });
  const ranked = rankEntries(state, T0);
  assert.deepEqual(ranked.map((e) => e.id), ["c_od", "cb_due", "c_high", "c_pre"]);
  assert.equal(ranked[0].overdue, true);
  assert.equal(ranked[1].kind, "callback");
  assert.equal(ranked[1].clock, iso(s(1)));
  // callback phone on a live call is not ranked
  const liveState = structuredClone(state);
  liveState.calls.push(
    makeCall("live", { state: "bridged", caller_number: "+14155550199", queue_id: null }),
  );
  assert.equal(rankEntries(liveState, T0).some((e) => e.id === "cb_due"), false);
  // line closed hides callbacks
  const closedState = structuredClone(state);
  closedState.lines[0].business_hours = CLOSED;
  assert.equal(rankEntries(closedState, T0).some((e) => e.kind === "callback" && e.lineId === "la"), false);
});

test("positionOf counts own line, shared-skill lines and due callbacks, ignores unshared lines and not-ready", () => {
  const triage = makeLine("lt", "triage", { priority: 8 });
  const intake = makeLine("li", "intake", { priority: 3 });
  const billing = makeLine("lb", "billing", { priority: 9 });
  const state = makeState({
    lines: [triage, intake, billing],
    agents: [
      makeAgent("a_both", { triage: 5, intake: 2 }, { status: "Away" }), // signed in, not ready counts
      makeAgent("a_bill", { billing: 5 }),
    ],
    calls: [
      queuedCall("c1", triage, { waiting_since: iso(s(0)), wait_entered_at: iso(s(0)) }),
      queuedCall("c2", intake, { waiting_since: iso(s(10)), wait_entered_at: iso(s(10)) }),
      queuedCall("c3", billing, { waiting_since: iso(s(-100)), wait_entered_at: iso(s(-100)) }),
      queuedCall("c4", triage, { waiting_since: iso(s(20)), wait_entered_at: iso(s(20)) }),
    ],
    callbacks: [
      cbRow("cb1", "li", "+14155550109", { order_since: iso(s(5)) }),
      cbRow("cb2", "lb", "+14155550108", { order_since: iso(s(-50)) }),
    ],
  });
  const c4 = state.calls.find((c) => c.id === "c4");
  // ahead of c4: c1 (triage priority 8, s0) only; billing is not shared.
  assert.equal(positionOf(state, c4, T0), 2);
  // ahead of c2 (intake priority 3, s10): c1, c4 (triage p8) and cb1 (intake p3, s5).
  assert.equal(positionOf(state, state.calls.find((c) => c.id === "c2"), T0), 4);
  // billing c3 is overdue at s-100, earlier than overdue cb2 at s-50.
  assert.equal(positionOf(state, state.calls.find((c) => c.id === "c3"), T0), 1);
});

test("chooseOffers: ready only, proficiency then ready_since then id, skips wraps, live calls, offers, declines, recording pending", () => {
  const line = makeLine("l1", "triage");
  const state = makeState({
    lines: [line],
    agents: [
      makeAgent("a_low", { triage: 4 }, { ready_since: iso(s(0)) }),
      makeAgent("a_high_new", { triage: 9 }, { ready_since: iso(s(50)) }),
      makeAgent("a_high_old", { triage: 9 }, { ready_since: iso(s(10)) }),
      makeAgent("a_busy", { triage: 10 }, { status: "Busy" }),
      makeAgent("a_wrap", { triage: 10 }),
      makeAgent("a_away", { triage: 10 }, { status: "Away" }),
    ],
    calls: [
      queuedCall("c_wait", line, { waiting_since: iso(s(0)), wait_entered_at: iso(s(0)) }),
      queuedCall("c_wrap", line, {
        state: "ended",
        agent_id: "a_wrap",
        connected_at: iso(s(1)),
        created_at: iso(s(0)),
      }),
    ],
  });
  // live call record for a_wrap must be ended with pending wrap: add disposition null
  let offers = chooseOffers(state, T0);
  assert.deepEqual(offers, [{ kind: "call", id: "c_wait", lineId: "l1", agentId: "a_high_old" }]);
  // a_high_new ready earlier after a call returns -> first
  const earlier = structuredClone(state);
  earlier.agents.find((a) => a.id === "a_high_new").ready_since = iso(s(1));
  offers = chooseOffers(earlier, T0);
  assert.equal(offers[0].agentId, "a_high_new");
  // declined agent is skipped
  const declined = structuredClone(state);
  declined.calls[0].declined_agent_ids = ["a_high_old"];
  offers = chooseOffers(declined, T0);
  assert.equal(offers[0].agentId, "a_high_new");
  // avoid list skips while avoid_until in future
  const avoided = structuredClone(state);
  avoided.calls[0].avoid_agent_ids = ["a_high_old"];
  avoided.calls[0].avoid_until = iso(s(60));
  offers = chooseOffers(avoided, T0);
  assert.equal(offers[0].agentId, "a_high_new");
  // after avoid_until expires it is eligible again
  offers = chooseOffers(avoided, s(61));
  assert.equal(offers[0].agentId, "a_high_old");
  // recording_notice_pending skips the call
  const rec = structuredClone(state);
  rec.calls[0].recording_notice_pending = true;
  assert.deepEqual(chooseOffers(rec, T0), []);
  // a live call offer blocks that agent from another offer (second call)
  const two = structuredClone(state);
  two.calls.push(queuedCall("c_wait2", line, { waiting_since: iso(s(1)), wait_entered_at: iso(s(1)) }));
  const first = chooseOffers(two, T0);
  assert.equal(first.length, 2);
  assert.notEqual(first[0].agentId, first[1].agentId);
  const busyOffer = structuredClone(state);
  busyOffer.agents.push(makeAgent("a_off", { triage: 7 }));
  busyOffer.callbacks.push(
    cbRow("cb_off", "l1", "+14155550188", {
      offered_agent_id: "a_off",
      offer_expires_at: iso(s(25)),
    }),
  );
  offers = chooseOffers(busyOffer, T0);
  assert.equal(offers[0].agentId, "a_high_old");
  // typed mode does not block live-call offer
  const typed = structuredClone(state);
  typed.calls[0].typed_mode = "entry";
  assert.equal(chooseOffers(typed, T0).length, 1);
});

test("chooseOffers skips an engaged supervisor and offers again once they leave", () => {
  const line = makeLine("l1", "triage");
  const listener = {
    id: "sv_a1_1",
    supervisor_id: "a1",
    name: "A One",
    mode: "listen",
    target_id: null,
    state: "active",
    started_at: iso(s(0)),
    socket: 7,
    joined_at: null,
    connected_at: iso(s(0)),
  };
  const state = makeState({
    lines: [line],
    agents: [makeAgent("a1", { triage: 9 }), makeAgent("a2", { triage: 5 })],
    calls: [
      queuedCall("c_wait", line, { waiting_since: iso(s(0)), wait_entered_at: iso(s(0)) }),
      makeCall("c_sup", { state: "bridged", agent_id: "a_other", supervision: [listener] }),
    ],
  });
  assert.equal(chooseOffers(state, T0)[0].agentId, "a2");
  const left = structuredClone(state);
  left.calls[1].supervision = [];
  assert.equal(chooseOffers(left, T0)[0].agentId, "a1");
  const startingOnly = structuredClone(state);
  startingOnly.calls[1].supervision = [{ ...listener, state: "starting" }];
  assert.equal(chooseOffers(startingOnly, T0)[0].agentId, "a2");
});

test("setReady sets ready_since only", () => {
  const state = makeState();
  const res = setReady(state, "a1", T0 + 5000);
  assert.equal(res.state.agents[0].ready_since, iso(T0 + 5000));
  assert.equal(res.changed, true);
  assert.equal(res.state.agents[0].status, "Available");
});

test("offerVariant picks callback_already, type_number_offer, callback_offer", () => {
  const line = makeLine("l1", "triage");
  const state = makeState({
    lines: [line],
    calls: [],
    callbacks: [cbRow("cb1", "l1", "+14155550123")],
  });
  assert.equal(offerVariant(state, makeCall("c1", { queue_id: "l1", caller_number: "+14155550123" })), "callback_already");
  assert.equal(offerVariant(state, makeCall("c2", { queue_id: "l1", caller_number: "+14155550124" })), "callback_offer");
  assert.equal(offerVariant(state, makeCall("c3", { queue_id: "l1", caller_number: null })), "type_number_offer");
  assert.equal(offerVariant(state, makeCall("cb1src", { queue_id: "l1", caller_number: "+14155550124" }), undefined), "callback_offer");
  const sourceState = makeState({
    lines: [line],
    callbacks: [cbRow("cb2", "l1", "+14155550124", { source_call_id: "c_src" })],
  });
  assert.equal(offerVariant(sourceState, makeCall("c_src", { queue_id: "l1", caller_number: "+14155550124" })), "callback_already");
});

// ---------------------------------------------------------------------------
// Section 3b: every way of waiting hears the offer

test("waiting in open line: first position+offer at 10 s, repeat every 60 s, blocks while say_active, never repeats higher position", () => {
  const line = makeLine("l1", "triage");
  const state = makeState({
    lines: [line],
    calls: [
      queuedCall("c1", line, { waiting_since: iso(T0), wait_entered_at: iso(T0), caller_number: "+14155550111" }),
      queuedCall("c2", line, { waiting_since: iso(s(1)), wait_entered_at: iso(s(1)), caller_number: "+14155550112" }),
    ],
  });
  assert.equal(tick(state, s(9)).changed, false);
  const first = tick(state, s(10));
  assert.equal(first.changed, true);
  const say1 = first.commands.find((c) => c.callId === "c1");
  assert.deepEqual(say1.clips, ["position_1", "callback_offer"]);
  const call1 = first.state.calls[0];
  assert.equal(call1.last_position, 1);
  assert.equal(call1.last_offer_clip_at, iso(s(10)));
  assert.equal(call1.last_clip_at, iso(s(10)));
  assert.equal(call1.say_active, true);
  // say_active blocks another clip for c1; c2 gets its own first offer at s(11)
  const secondTick = tick(first.state, s(11));
  assert.equal(secondTick.commands.some((c) => c.callId === "c1"), false);
  assert.ok(secondTick.commands.some((c) => c.callId === "c2"));
  const done = onSayDone(first.state, { callId: "c1", reason: "cut", now: s(12) });
  assert.equal(done.state.calls[0].say_active, false);
  // Repeat before 60 s after last offer? at s(70) exactly 60 s from s(10)
  assert.equal(tick(done.state, s(69)).commands.some((c) => c.callId === "c1"), false);
  const repeat = tick(done.state, s(70));
  const say2 = repeat.commands.find((c) => c.callId === "c1");
  // position unchanged: no position clip, just offer
  assert.deepEqual(say2.clips, ["callback_offer"]);

  // Position drop: c2 enters ahead? position becomes lower for c1 only if new caller higher priority ahead; test lowering
  const lineA = makeLine("la", "triage", { priority: 9 });
  const lineB = makeLine("lb", "triage", { priority: 1 });
  const dropState = makeState({
    lines: [lineA, lineB],
    agents: [makeAgent("a1", ["triage"])],
    calls: [
      queuedCall("c1", lineB, { waiting_since: iso(s(0)), wait_entered_at: iso(s(0)), last_position: 2, last_clip_at: iso(s(5)), last_offer_clip_at: iso(s(5)) }),
      queuedCall("c2", lineA, { waiting_since: iso(s(100)), wait_entered_at: iso(s(100)) }),
    ],
  });
  // c1 last position 2; current position: c2 priority 9 ahead, c1 second => 2 (not lower)
  assert.equal(positionOf(dropState, dropState.calls[0], s(30)), 2);
  const lower = structuredClone(dropState);
  lower.calls = [lower.calls[0]]; // c2 gone, position 1, last_position 2
  lower.calls[0].say_active = false;
  lower.calls[0].last_clip_at = iso(s(5));
  lower.calls[0].last_offer_clip_at = iso(s(5));
  const drop = tick(lower, s(21)); // 16 s since last_clip; offer clock 16s since last offer
  const dropSay = drop.commands.find((c) => c.callId === "c1");
  assert.deepEqual(dropSay.clips, ["position_1", "callback_offer"]);
  assert.equal(drop.state.calls[0].last_position, 1);
  assert.equal(drop.state.calls[0].last_clip_at, iso(s(21)));

  // Position rise is never announced
  const rise = structuredClone(lower);
  rise.calls[0].last_position = 2;
  rise.lines.push(makeLine("lc", "triage", { priority: 10 }));
  rise.calls.push(
    queuedCall("c_hi", makeLine("lc", "triage", { priority: 10 }), {
      waiting_since: iso(s(0)),
      wait_entered_at: iso(s(0)),
      last_position: 1,
      last_clip_at: iso(s(0)),
      last_offer_clip_at: iso(s(0)),
    }),
  );
  rise.calls[0].last_clip_at = iso(s(0));
  rise.calls[0].last_offer_clip_at = iso(s(0));
  // c1 position rises from 2? c_hi priority 10 ahead, c1 position 2 equal to last_position 2; not lower
  assert.equal(positionOf(rise, rise.calls[0], s(20)), 2);
  const riseTick = tick(rise, s(20));
  const riseSay = riseTick.commands.find((c) => c.callId === "c1");
  // only offer due (60 s? at s20 last offer s0 -> 20 s, not 60), none
  assert.equal(riseSay, undefined);
});

test("waiting never hears clips while offered to staff; offer to staff pauses clip cadence", () => {
  const line = makeLine("l1", "triage");
  const state = makeState({
    lines: [line],
    calls: [
      queuedCall("c1", line, {
        offered_agent_id: "a1",
        agent_id: "a1",
        state: "agent_ringing",
        waiting_since: iso(T0),
        wait_entered_at: iso(T0),
      }),
    ],
  });
  const res = tick(state, s(20));
  assert.equal(res.commands.length, 0);
  assert.equal(res.state.calls[0].state, "agent_ringing");
  const declined = structuredClone(res.state);
  declined.calls[0].state = "queued";
  declined.calls[0].offered_agent_id = null;
  declined.calls[0].agent_id = null;
  declined.calls[0].avoid_agent_ids = ["a1"];
  declined.calls[0].avoid_until = iso(s(140));
  const after = tick(declined, s(21));
  const say = after.commands.find((c) => c.callId === "c1");
  assert.deepEqual(say.clips, ["position_1", "callback_offer"]);
  assert.equal(after.state.calls[0].avoid_until, iso(s(140)));
});

test("overdue caller overflows only to an open target with room and signed-in staff, once, with overflow_notice + offer", () => {
  const line = makeLine("l1", "triage", { max_wait_seconds: 60, overflow_queue_id: "l2" });
  const target = makeLine("l2", "intake", { priority: 3, max_waiting: 2 });
  const base = () =>
    makeState({
      lines: [line, target],
      agents: [
        makeAgent("a1", ["triage"]),
        makeAgent("a2", ["intake"], { status: "Away" }), // signed in counts even if Away
      ],
      calls: [
        queuedCall("c1", line, {
          waiting_since: iso(s(-120)),
          wait_entered_at: iso(s(-50)),
          last_offer_clip_at: iso(s(-40)),
          last_clip_at: iso(s(-40)),
          caller_number: "+14155550111",
        }),
      ],
    });
  const moved = tick(base(), T0);
  const call = moved.state.calls[0];
  assert.equal(call.queue_id, "l2");
  assert.equal(call.line_id, "l2");
  assert.equal(call.skill, "intake");
  assert.equal(call.priority, 3);
  assert.equal(call.waiting_since, iso(s(-120)));
  assert.equal(call.overflow_count, 1);
  assert.equal(call.wait_entered_at, iso(T0));
  assert.equal(call.last_offer_clip_at, iso(T0));
  assert.equal(call.last_clip_at, iso(T0));
  assert.equal(call.say_active, true);
  const say = moved.commands.find((c) => c.callId === "c1");
  assert.deepEqual(say.clips, ["overflow_notice", "callback_offer"]);
  assert.ok(moved.events.some((e) => e.type === "overflowed"));
  // never a second overflow
  const second = tick(moved.state, s(1));
  assert.equal(second.commands.length, 0);

  // target closed -> stay and apology+offer if 60 s due
  const closedTarget = base();
  closedTarget.lines[1].business_hours = CLOSED;
  closedTarget.calls[0].last_offer_clip_at = iso(s(-61));
  closedTarget.calls[0].last_clip_at = iso(s(-61));
  const stayClosed = tick(closedTarget, T0);
  assert.equal(stayClosed.state.calls[0].queue_id, "l1");
  assert.equal(stayClosed.state.calls[0].overflow_count, 0);
  assert.deepEqual(stayClosed.commands[0].clips, ["apology", "callback_offer"]);

  // target full -> stay unchanged (no clip unless 60s)
  const fullTarget = base();
  fullTarget.lines[1].max_waiting = 1;
  fullTarget.calls.push(
    queuedCall("c_other", fullTarget.lines[1], { waiting_since: iso(s(-5)), wait_entered_at: iso(s(-5)) }),
  );
  fullTarget.calls[0].last_offer_clip_at = iso(s(-61));
  const stayFull = tick(fullTarget, T0);
  assert.equal(stayFull.state.calls[0].queue_id, "l1");
  assert.equal(stayFull.state.calls[0].overflow_count, 0);
  assert.deepEqual(stayFull.commands[0].clips, ["apology", "callback_offer"]);

  // target has no signed-in staff -> stay
  const noStaff = base();
  noStaff.agents = noStaff.agents.filter((a) => a.id !== "a2");
  noStaff.calls[0].last_offer_clip_at = iso(s(-61));
  const stayNoStaff = tick(noStaff, T0);
  assert.equal(stayNoStaff.state.calls[0].queue_id, "l1");
  assert.equal(stayNoStaff.state.calls[0].overflow_count, 0);
});

test("waiting when line closes keeps hearing offers every 60 s, stays queued, never hangs up; hidden and duplicate variants", () => {
  const line = makeLine("l1", "triage", { business_hours: CLOSED });
  const state = makeState({
    lines: [line],
    agents: [makeAgent("a1", ["triage"])],
    calls: [
      queuedCall("c1", line, {
        waiting_since: iso(s(0)),
        wait_entered_at: iso(s(0)),
        caller_number: null,
        last_position: 1,
        last_offer_clip_at: iso(s(-60)),
        last_clip_at: iso(s(-60)),
      }),
    ],
  });
  const res = tick(state, T0);
  assert.equal(res.state.calls[0].state, "queued");
  assert.equal(res.state.calls[0].queue_id, "l1");
  assert.deepEqual(res.commands[0].clips, ["type_number_offer"]);
  assert.equal(res.commands.some((c) => c.type === "hangup"), false);

  // already-open request variant
  const dupState = makeState({
    lines: [makeLine("l1", "triage")],
    calls: [
      queuedCall("c2", makeLine("l1", "triage"), {
        waiting_since: iso(s(0)),
        wait_entered_at: iso(s(0)),
        last_offer_clip_at: iso(s(-60)),
        last_clip_at: iso(s(-60)),
      }),
    ],
    callbacks: [cbRow("cb1", "l1", "+14155550123")],
  });
  const dup = tick(dupState, T0);
  assert.deepEqual(dup.commands[0].clips, ["callback_already"]);
});

test("waiting while a callback is offered to staff still gets own offers; phone live guards callback", () => {
  const line = makeLine("l1", "triage");
  const state = makeState({
    lines: [line],
    agents: [makeAgent("a1", ["triage"])],
    calls: [
      queuedCall("c1", line, {
        waiting_since: iso(s(0)),
        wait_entered_at: iso(s(0)),
        last_offer_clip_at: iso(s(-60)),
        last_clip_at: iso(s(-60)),
        caller_number: "+14155550110",
      }),
    ],
    callbacks: [
      cbRow("cb1", "l1", "+14155550123", {
        offered_agent_id: "a1",
        offer_expires_at: iso(s(25)),
      }),
      cbRow("cb_live", "l1", "+14155550111", { order_since: iso(s(-10)) }),
    ],
  });
  state.calls.push(
    makeCall("live_other", { state: "bridged", caller_number: "+14155550111" }),
  );
  const res = tick(state, T0);
  assert.deepEqual(res.commands.find((c) => c.callId === "c1").clips, ["callback_offer"]);
  // live call from another number blocks cb_live from ranking/offering
  const ranked = rankEntries(res.state, T0);
  assert.equal(ranked.some((e) => e.id === "cb_live"), false);
  assert.equal(res.offers.some((o) => o.id === "cb_live"), false);
});

test("typing keeps place and pauses clips; endTyping restarts offer clock 60 s later", () => {
  const line = makeLine("l1", "triage");
  const state = makeState({
    lines: [line],
    calls: [
      queuedCall("c1", line, {
        caller_number: null,
        waiting_since: iso(s(0)),
        wait_entered_at: iso(s(0)),
        last_offer_clip_at: iso(s(10)),
        last_clip_at: iso(s(10)),
        last_position: 1,
      }),
    ],
  });
  let typed = onCallerKey(state, { callId: "c1", digit: "1", now: s(20) }).state;
  typed.calls[0].say_active = false; // prompt finished
  typed.calls[0].typed_deadline = iso(s(100));
  const during = tick(typed, s(80));
  assert.equal(during.changed, false); // typing blocks clips; no offer at s(80)
  assert.equal(during.commands.length, 0);

  // Finish the second try via key 2 in confirm -> back to hold, clock restarts at s(90)
  const confirmState = structuredClone(typed);
  confirmState.calls[0].typed_mode = "confirm";
  confirmState.calls[0].typed_tries = 2;
  confirmState.calls[0].typed_digits = "4155550123";
  confirmState.calls[0].typed_deadline = iso(s(98));
  const finished = onTypedDigit(confirmState, { callId: "c1", digit: "2", now: s(90) });
  const call = finished.state.calls[0];
  assert.equal(call.typed_mode, null);
  assert.equal(call.queue_id, "l1");
  assert.equal(call.waiting_since, iso(s(0)));
  assert.equal(call.last_position, 1);
  assert.equal(call.last_offer_clip_at, iso(s(90)));
  assert.equal(tick(finished.state, s(99)).changed, false);
  const nextOffer = tick(finished.state, s(90) + 60000);
  const say = nextOffer.commands.find((c) => c.callId === "c1");
  assert.deepEqual(say.clips, ["type_number_offer"]);
  assert.equal(nextOffer.state.calls[0].last_offer_clip_at, iso(s(150)));
});

test("recording notice pending holds line clips and offers until cleared", () => {
  const line = makeLine("l1", "triage");
  const state = makeState({
    lines: [line],
    calls: [
      queuedCall("c1", line, {
        waiting_since: iso(s(0)),
        wait_entered_at: iso(s(0)),
        recording_notice_pending: { clip: "recording_notice", until: iso(s(30)) },
      }),
    ],
  });
  const held = tick(state, s(20));
  assert.equal(held.commands.length, 0);
  assert.equal(held.changed, false);
  assert.equal(chooseOffers(state, s(20)).length, 0);
  const released = structuredClone(state);
  released.calls[0].recording_notice_pending = false;
  const res = tick(released, s(20));
  assert.deepEqual(res.commands[0].clips, ["position_1", "callback_offer"]);
});

test("enqueueTransferred: ok resets clocks, keeps waiting_since when returning, refuses closed/full/no_staff without change", () => {
  const l1 = makeLine("l1", "triage", { priority: 8 });
  const l2 = makeLine("l2", "intake", { priority: 3, max_waiting: 1 });
  const state = makeState({
    lines: [l1, l2],
    agents: [makeAgent("a1", ["triage", "intake"])],
    calls: [
      makeCall("c1", {
        state: "bridged",
        caller_number: "+14155550111",
        queue_id: null,
        waiting_since: iso(s(-100)),
        last_position: 1,
      }),
    ],
  });
  const ok = enqueueTransferred(state, { callId: "c1", lineId: "l2", now: T0 });
  assert.equal(ok.ok, true);
  const call = ok.state.calls[0];
  assert.equal(call.state, "queued");
  assert.equal(call.queue_id, "l2");
  assert.equal(call.skill, "intake");
  assert.equal(call.priority, 3);
  assert.equal(call.waiting_since, iso(s(-100)));
  assert.equal(ok.waiting_since, iso(s(-100)));
  assert.equal(call.wait_entered_at, iso(T0));
  assert.equal(call.last_offer_clip_at, null);
  assert.equal(call.last_clip_at, null);
  assert.equal(call.last_position, 1);
  // first offer at 10 s
  assert.equal(tick(ok.state, s(9)).changed, false);
  const first = tick(ok.state, s(10));
  assert.ok(first.commands.some((c) => c.callId === "c1"));

  // closed refusal
  const closed = structuredClone(state);
  closed.lines[1].business_hours = CLOSED;
  const refusedClosed = enqueueTransferred(closed, { callId: "c1", lineId: "l2", now: T0 });
  assert.deepEqual(
    { ok: refusedClosed.ok, reason: refusedClosed.reason, changed: refusedClosed.changed },
    { ok: false, reason: "closed", changed: false },
  );
  assert.deepEqual(refusedClosed.state, closed);

  // full refusal
  const full = structuredClone(state);
  full.calls.push(queuedCall("c_other", l2, { waiting_since: iso(0), wait_entered_at: iso(0) }));
  const refusedFull = enqueueTransferred(full, { callId: "c1", lineId: "l2", now: T0 });
  assert.equal(refusedFull.reason, "full");
  assert.deepEqual(refusedFull.state, full);

  // no staff refusal
  const noStaff = structuredClone(state);
  noStaff.agents = [makeAgent("a1", ["triage"])];
  const refusedNoStaff = enqueueTransferred(noStaff, { callId: "c1", lineId: "l2", now: T0 });
  assert.equal(refusedNoStaff.reason, "no_staff");
  assert.deepEqual(refusedNoStaff.state, noStaff);
});

test("returnToLine keeps waiting_since and last_position, resets offer clocks, clears typing, always accepted", () => {
  const line = makeLine("l1", "triage", { business_hours: CLOSED, max_waiting: 0 });
  const state = makeState({
    lines: [line],
    calls: [
      makeCall("c1", {
        state: "bridged",
        queue_id: "l1",
        line_id: "l1",
        waiting_since: iso(s(-200)),
        last_position: 3,
        typed_mode: "entry",
        typed_digits: "415",
        last_offer_clip_at: iso(s(-10)),
        last_clip_at: iso(s(-10)),
        agent_id: "a1",
        offered_agent_id: "a1",
      }),
    ],
  });
  const res = returnToLine(state, { callId: "c1", now: T0 });
  const call = res.state.calls[0];
  assert.equal(call.state, "queued");
  assert.equal(call.waiting_since, iso(s(-200)));
  assert.equal(call.wait_entered_at, iso(T0));
  assert.equal(call.last_offer_clip_at, null);
  assert.equal(call.last_clip_at, null);
  assert.equal(call.last_position, 3);
  assert.equal(call.typed_mode, null);
  assert.equal(call.agent_id, null);
  assert.equal(call.offered_agent_id, null);
  const first = tick(res.state, s(10));
  const say = first.commands.find((c) => c.callId === "c1");
  // last_position 3 means position 1 (lower) IS announced
  assert.deepEqual(say.clips, ["position_1", "callback_offer"]);

  // connected callback call returns to its callback line
  const cbState = makeState({
    lines: [makeLine("l1", "triage")],
    calls: [makeCall("cb_call", { state: "bridged", queue_id: null, callback_id: "cb1", destination_number: "+14155550123" })],
    callbacks: [cbRow("cb1", "l1", "+14155550123", { status: "calling", agent_id: "a1", call_id: "cb_call" })],
  });
  const returned = returnToLine(cbState, { callId: "cb_call", now: T0 });
  assert.equal(returned.state.calls[0].state, "queued");
  assert.equal(returned.state.calls[0].queue_id, "l1");
  assert.equal(returned.state.calls[0].line_id, "l1");
});

// ---------------------------------------------------------------------------
// Callback offers, claims, attempts, outcomes, closing, tick deadlines

test("offerCallback sets 25 s offer; chooseOffers skips agents with live callback offer", () => {
  const line = makeLine("l1", "triage");
  const state = makeState({
    lines: [line],
    agents: [makeAgent("a1", ["triage"]), makeAgent("a2", ["triage"])],
    callbacks: [cbRow("cb1", "l1", "+14155550123", { order_since: iso(T0) })],
  });
  const offered = offerCallback(state, "cb1", "a1", s(1));
  assert.equal(offered.changed, true);
  const cb = offered.state.callbacks[0];
  assert.equal(cb.offered_agent_id, "a1");
  assert.equal(cb.offer_expires_at, iso(s(1) + CALLBACK_ANSWER_MS));
  assert.equal(offered.commands.length, 0);
  assert.equal(offered.state.agents[0].status, "Available");
  // a1 has live callback offer; chooseOffers picks a2 if another entry
  const two = structuredClone(offered.state);
  two.callbacks.push(cbRow("cb2", "l1", "+14155550124", { order_since: iso(s(1)) }));
  const offers = chooseOffers(two, s(2));
  assert.equal(offers.length, 1);
  assert.equal(offers[0].id, "cb2");
  assert.equal(offers[0].agentId, "a2");
});

test("declineCallbackOffer clears offer, skips agent 120 s, timeout emits callback_offer_missed; second decline is no-op", () => {
  const line = makeLine("l1", "triage");
  const state = makeState({
    lines: [line],
    agents: [makeAgent("a1", ["triage"])],
    callbacks: [cbRow("cb1", "l1", "+14155550123", { offered_agent_id: "a1", offer_expires_at: iso(s(26)) })],
  });
  const declined = declineCallbackOffer(state, { callbackId: "cb1", agentId: "a1", now: s(1) });
  assert.equal(declined.changed, true);
  const cb = declined.state.callbacks[0];
  assert.equal(cb.offered_agent_id, null);
  assert.equal(cb.offer_expires_at, null);
  assert.deepEqual(cb.skipped_agent_ids, ["a1"]);
  assert.equal(cb.skipped_until, iso(s(1) + SKIP_AFTER_DECLINE_MS));
  assert.equal(declined.events.length, 0);
  const noop = declineCallbackOffer(declined.state, { callbackId: "cb1", agentId: "a1", now: s(2) });
  assert.equal(noop.changed, false);
  // skipped agent not offered; after skip expires eligible again
  assert.equal(chooseOffers(declined.state, s(2)).length, 0);
  assert.equal(chooseOffers(declined.state, s(1) + SKIP_AFTER_DECLINE_MS + 1).length, 1);
  // timeout event
  const timedOut = declineCallbackOffer(state, {
    callbackId: "cb1",
    agentId: "a1",
    now: s(1),
    timeout: true,
  });
  assert.ok(timedOut.events.some((e) => e.type === "callback_offer_missed"));
});

test("tick (e) expires callback offers, skips agent 120 s, emits callback_offer_missed", () => {
  const line = makeLine("l1", "triage");
  const state = makeState({
    lines: [line],
    agents: [makeAgent("a1", ["triage"]), makeAgent("a2", ["triage"])],
    callbacks: [cbRow("cb1", "l1", "+14155550123", { offered_agent_id: "a1", offer_expires_at: iso(s(25)) })],
  });
  assert.equal(tick(state, s(24)).changed, false);
  const expired = tick(state, s(25));
  assert.equal(expired.changed, true);
  const cb = expired.state.callbacks[0];
  assert.equal(cb.offered_agent_id, null);
  assert.deepEqual(cb.skipped_agent_ids, ["a1"]);
  assert.equal(cb.skipped_until, iso(s(25) + SKIP_AFTER_DECLINE_MS));
  assert.ok(expired.events.some((e) => e.type === "callback_offer_missed" && e.agentId === "a1"));
  // callback is due again; chooseOffers should choose a2, not a1
  const offers = expired.offers;
  assert.equal(offers.length, 1);
  assert.equal(offers[0].agentId, "a2");
});

test("claimCallback: success dials callback, reserves agent Busy; refusals with exact 409 messages", () => {
  const line = makeLine("l1", "triage");
  const mk = (over = {}) => {
    const st = makeState({
      lines: [line],
      agents: [
        makeAgent("a1", { triage: 9 }),
        makeAgent("a2", { intake: 5 }),
        makeAgent("a_away", { triage: 5 }, { status: "Away" }),
      ],
      callbacks: [cbRow("cb1", "l1", "+14155550123", { order_since: iso(T0), ...over.callback })],
      calls: over.calls ?? [],
    });
    return st;
  };
  const state = mk();
  const claimed = claimCallback(state, { callbackId: "cb1", agentId: "a1", now: s(1) });
  assert.equal(claimed.ok, true);
  assert.deepEqual(claimed.commands, [{ type: "dialCallback", callbackId: "cb1", agentId: "a1" }]);
  const cb = claimed.state.callbacks[0];
  assert.equal(cb.status, "calling");
  assert.equal(cb.agent_id, "a1");
  assert.equal(cb.claimed_at, iso(s(1)));
  assert.equal(cb.attempts, 1);
  assert.equal(cb.offered_agent_id, null);
  assert.equal(claimed.state.agents.find((a) => a.id === "a1").status, "Busy");

  // second claim -> already calling
  const second = claimCallback(claimed.state, { callbackId: "cb1", agentId: "a1", now: s(2) });
  assert.equal(second.ok, false);
  assert.equal(second.status, 409);
  assert.equal(second.error, "already calling");
  assert.deepEqual(second.state, claimed.state);

  // offered to another person
  const offeredState = mk({ callback: { offered_agent_id: "a2", offer_expires_at: iso(s(20)) } });
  const wrongAgent = claimCallback(offeredState, { callbackId: "cb1", agentId: "a1", now: s(1) });
  assert.equal(wrongAgent.error, "offered to another person");

  // not ready variants
  for (const mut of [
    (st) => { st.agents[0].status = "Break"; },
    (st) => { st.agents[0].browser_present = false; },
    (st) => { st.agents[0].signed_in = false; },
    (st) => { st.agents[0].ready_since = iso(s(1)); st.calls.push(makeCall("live", { state: "bridged", agent_id: "a1" })); },
  ]) {
    const bad = mk();
    mut(bad);
    const res = claimCallback(bad, { callbackId: "cb1", agentId: "a1", now: s(1) });
    assert.equal(res.error, "not ready");
  }

  // line closed
  const closed = mk();
  closed.lines[0].business_hours = CLOSED;
  assert.equal(claimCallback(closed, { callbackId: "cb1", agentId: "a1", now: s(1) }).error, "line closed");

  // number on a call (same phone live)
  const phoneLive = mk({
    calls: [makeCall("live", { state: "bridged", caller_number: "+14155550123" })],
  });
  assert.equal(claimCallback(phoneLive, { callbackId: "cb1", agentId: "a1", now: s(1) }).error, "number on a call");

  // source call live (typed request hidden number)
  const sourceLive = mk({
    callback: { source_call_id: "src_call" },
    calls: [makeCall("src_call", { state: "queued", caller_number: null })],
  });
  assert.equal(claimCallback(sourceLive, { callbackId: "cb1", agentId: "a1", now: s(1) }).error, "number on a call");

  // no skill
  assert.equal(claimCallback(state, { callbackId: "cb1", agentId: "a2", now: s(1) }).error, "no skill");

  // not due (future schedule, future next_try, null order)
  for (const callback of [
    { scheduled_at: iso(s(100)) },
    { next_try_at: iso(s(100)) },
    { order_since: null },
  ]) {
    const notDue = mk({ callback });
    assert.equal(claimCallback(notDue, { callbackId: "cb1", agentId: "a1", now: s(1) }).error, "not due");
  }
});

test("claim reserves person: simultaneous live-call offer cannot take them; reserved agent claim works", () => {
  const line = makeLine("l1", "triage");
  const state = makeState({
    lines: [line],
    agents: [makeAgent("a1", { triage: 9 })],
    calls: [queuedCall("c1", line, { waiting_since: iso(s(0)), wait_entered_at: iso(s(0)), caller_number: "+14155550199" })],
    callbacks: [cbRow("cb1", "l1", "+14155550123", { order_since: iso(T0) })],
  });
  const claimed = claimCallback(state, { callbackId: "cb1", agentId: "a1", now: s(1) });
  assert.equal(claimed.ok, true);
  assert.equal(claimed.state.agents[0].status, "Busy");
  assert.deepEqual(chooseOffers(claimed.state, s(1)), []);
  // later claim offer expired/person still Busy; release via attempt
});

test("tick (0) sets order_since when line opens, scheduled_at arrives, next_try passes; not before", () => {
  const line = makeLine("l1", "triage", { business_hours: CLOSED });
  const state = makeState({
    lines: [line],
    callbacks: [
      cbRow("cb_wait", "l1", "+14155550101", { order_since: null, scheduled_at: iso(s(100)) }),
      cbRow("cb_try", "l1", "+14155550102", { order_since: null, next_try_at: iso(s(200)) }),
    ],
  });
  // line closed: nothing
  assert.equal(tick(state, T0).changed, false);
  const opened = structuredClone(state);
  opened.lines[0].business_hours = OPEN_ALWAYS;
  const stillEarly = tick(opened, T0);
  assert.equal(stillEarly.changed, false); // both scheduled/next_try still future
  const due = tick(opened, s(100));
  assert.equal(due.changed, true);
  assert.equal(due.state.callbacks.find((c) => c.id === "cb_wait").order_since, iso(s(100)));
  assert.equal(due.state.callbacks.find((c) => c.id === "cb_try").order_since, null);
  const dueTry = tick(due.state, s(200));
  assert.equal(dueTry.state.callbacks.find((c) => c.id === "cb_try").order_since, iso(s(200)));
});

test("tick (0b): answer deadline passes -> onAttempt(no_answer), hangs up dialing call, releases agent, retries", () => {
  const line = makeLine("l1", "triage");
  const state = makeState({
    lines: [line],
    agents: [makeAgent("a1", ["triage"])],
    calls: [
      makeCall("call1", {
        state: "customer_dialing",
        agent_id: "a1",
        offered_agent_id: "a1",
        callback_id: "cb1",
        answer_deadline: iso(s(25)),
      }),
    ],
    callbacks: [
      cbRow("cb1", "l1", "+14155550123", {
        status: "calling",
        agent_id: "a1",
        attempts: 1,
        claimed_at: iso(s(1)),
        call_id: "call1",
      }),
    ],
  });
  state.agents[0].status = "Busy";
  assert.equal(tick(state, s(24)).changed, false);
  const ticked = tick(state, s(25));
  assert.equal(ticked.changed, true);
  const call = ticked.state.calls[0];
  assert.equal(call.answer_deadline, null);
  const cb = ticked.state.callbacks[0];
  assert.equal(cb.status, "pending");
  assert.equal(cb.attempts, 1);
  assert.equal(cb.next_try_at, iso(s(25) + CALLBACK_RETRY_MS));
  assert.equal(cb.order_since, null);
  assert.equal(cb.agent_id, null);
  assert.equal(ticked.state.agents[0].status, "Available");
  assert.equal(ticked.state.agents[0].ready_since, iso(s(25)));
  assert.ok(ticked.commands.some((c) => c.type === "hangup" && c.callId === "call1"));
  assert.ok(ticked.events.some((e) => e.type === "callback_attempt" && e.result === "no_answer"));
});

test("onAttempt all results: left_message, limit_refused refunds try, 3 tries failed, agent released; events", () => {
  const line = makeLine("l1", "triage");
  const mk = (over = {}) => {
    const st = makeState({
      lines: [line],
      agents: [makeAgent("a1", ["triage"], { status: "Busy" })],
      calls: [makeCall("call1", { state: "bridged", connected_at: iso(s(1)), agent_id: "a1", callback_id: "cb1" })],
      callbacks: [
        cbRow("cb1", "l1", "+14155550123", {
          status: "calling",
          agent_id: "a1",
          attempts: 1,
          claimed_at: iso(s(1)),
          call_id: "call1",
          ...over,
        }),
      ],
    });
    return st;
  };
  const left = onAttempt(mk(), { callbackId: "cb1", result: "left_message", now: s(10) });
  assert.equal(left.state.callbacks[0].status, "completed");
  assert.equal(left.state.callbacks[0].disposition, "Left a message");
  assert.equal(left.state.agents[0].status, "Available");
  assert.equal(left.state.agents[0].ready_since, iso(s(10)));
  assert.equal(left.commands.some((c) => c.type === "hangup"), false); // already connected

  const limit = onAttempt(mk(), { callbackId: "cb1", result: "limit_refused", now: s(10) });
  assert.equal(limit.state.callbacks[0].status, "pending");
  assert.equal(limit.state.callbacks[0].attempts, 0);
  assert.equal(limit.state.callbacks[0].next_try_at, iso(s(10) + CALLBACK_RETRY_MS));
  assert.equal(limit.state.callbacks[0].order_since, null);
  assert.equal(limit.state.agents[0].status, "Available");

  const busy = onAttempt(mk(), { callbackId: "cb1", result: "busy", now: s(10) });
  assert.equal(busy.state.callbacks[0].status, "pending");
  assert.equal(busy.state.callbacks[0].attempts, 1);
  assert.equal(busy.state.callbacks[0].next_try_at, iso(s(10) + CALLBACK_RETRY_MS));
  assert.ok(busy.events.some((e) => e.type === "callback_attempt" && e.result === "busy"));

  const final = onAttempt(mk({ attempts: 3 }), { callbackId: "cb1", result: "no_answer", now: s(10) });
  assert.equal(final.state.callbacks[0].status, "failed");
  assert.equal(final.state.callbacks[0].next_try_at, null);
  assert.equal(final.state.agents[0].status, "Available");

  for (const result of ["try_later", "no_answer", "caller_hung_up", "busy", "refused", "dial_failed"]) {
    const res = onAttempt(mk(), { callbackId: "cb1", result, now: s(10) });
    assert.equal(res.state.callbacks[0].status, "pending", result);
    assert.equal(res.state.callbacks[0].next_try_at, iso(s(10) + CALLBACK_RETRY_MS), result);
  }
});

test("onAttempt while dialing hangs up; connected call ending without outcome does not complete", () => {
  const line = makeLine("l1", "triage");
  const state = makeState({
    lines: [line],
    agents: [makeAgent("a1", ["triage"], { status: "Busy" })],
    calls: [makeCall("call1", { state: "customer_dialing", agent_id: "a1", callback_id: "cb1" })],
    callbacks: [
      cbRow("cb1", "l1", "+14155550123", {
        status: "calling",
        agent_id: "a1",
        attempts: 1,
        call_id: "call1",
      }),
    ],
  });
  const dialFail = onAttempt(state, { callbackId: "cb1", result: "dial_failed", now: s(5) });
  assert.ok(dialFail.commands.some((c) => c.type === "hangup" && c.callId === "call1"));
  assert.equal(dialFail.state.callbacks[0].status, "pending");
  assert.equal(dialFail.state.agents[0].status, "Available");

  // connected callback call ends: still calling, staff wrap-up outcome completes
  const connected = makeState({
    lines: [line],
    agents: [makeAgent("a1", ["triage"], { status: "Busy" })],
    calls: [
      makeCall("call1", {
        state: "bridged",
        connected_at: iso(s(2)),
        agent_id: "a1",
        callback_id: "cb1",
      }),
    ],
    callbacks: [
      cbRow("cb1", "l1", "+14155550123", {
        status: "calling",
        agent_id: "a1",
        attempts: 1,
        call_id: "call1",
      }),
    ],
  });
  const ended = onCallEnded(connected, { callId: "call1", agentId: "a1", now: s(20) });
  assert.equal(ended.state.callbacks[0].status, "calling");
  assert.equal(ended.state.agents[0].status, "Available");
  assert.ok(Array.isArray(ended.offers));
  const outcome = onAnsweredOutcome(ended.state, {
    callbackId: "cb1",
    disposition: "Resolved",
    now: s(25),
  });
  assert.equal(outcome.state.callbacks[0].status, "completed");
  assert.equal(outcome.state.callbacks[0].disposition, "Resolved");
  assert.equal(outcome.state.agents[0].ready_since, iso(s(25)));
});

test("onCallEnded unconnected callback call goes to onAttempt(caller_hung_up), not completed; releases agent, returns offers", () => {
  const line = makeLine("l1", "triage");
  const state = makeState({
    lines: [line],
    agents: [
      makeAgent("a1", ["triage"], { status: "Busy" }),
      makeAgent("a2", ["triage"]),
    ],
    calls: [
      makeCall("call1", {
        state: "customer_dialing",
        agent_id: "a1",
        callback_id: "cb1",
        answer_deadline: iso(s(25)),
      }),
    ],
    callbacks: [
      cbRow("cb1", "l1", "+14155550123", {
        status: "calling",
        agent_id: "a1",
        attempts: 1,
        call_id: "call1",
      }),
    ],
  });
  const res = onCallEnded(state, { callId: "call1", agentId: "a1", now: s(3) });
  assert.equal(res.state.callbacks[0].status, "pending");
  assert.equal(res.state.callbacks[0].last_error, "caller_hung_up");
  assert.equal(res.state.callbacks[0].next_try_at, iso(s(3) + CALLBACK_RETRY_MS));
  assert.equal(res.state.callbacks[0].order_since, null);
  assert.equal(res.state.calls[0].state, "ended");
  assert.equal(res.state.calls[0].answer_deadline, null);
  assert.equal(res.state.agents.find((a) => a.id === "a1").status, "Available");
  assert.ok(Array.isArray(res.offers));
});

test("reopenFailed resets failed row, closeCallback pending/failed cancelled, calling refused end the call first", () => {
  const line = makeLine("l1", "triage");
  const state = makeState({
    lines: [line],
    callbacks: [
      cbRow("cb_failed", "l1", "+14155550123", { status: "failed", attempts: 3, last_error: "no_answer", ended_at: iso(s(10)) }),
      cbRow("cb_pending", "l1", "+14155550124"),
      cbRow("cb_calling", "l1", "+14155550125", { status: "calling", attempts: 1, agent_id: "a1" }),
    ],
  });
  const reopened = reopenFailed(state, { callbackId: "cb_failed", now: s(30) });
  const cb = reopened.state.callbacks.find((c) => c.id === "cb_failed");
  assert.equal(cb.status, "pending");
  assert.equal(cb.attempts, 0);
  assert.equal(cb.next_try_at, null);
  assert.equal(cb.order_since, iso(s(30)));
  assert.equal(cb.ended_at, null);

  const closedPending = closeCallback(reopened.state, { callbackId: "cb_pending", reason: "served", now: s(31) });
  assert.equal(closedPending.ok, true);
  assert.equal(closedPending.state.callbacks.find((c) => c.id === "cb_pending").status, "cancelled");
  assert.equal(closedPending.state.callbacks.find((c) => c.id === "cb_pending").last_error, "served");
  assert.equal(closedPending.changed, true);

  const closedFailed = closeCallback(state, { callbackId: "cb_failed", reason: "no longer needed", now: s(31) });
  assert.equal(closedFailed.state.callbacks.find((c) => c.id === "cb_failed").status, "cancelled");

  const refused = closeCallback(state, { callbackId: "cb_calling", reason: "x", now: s(31) });
  assert.equal(refused.ok, false);
  assert.equal(refused.status, 409);
  assert.equal(refused.error, "end the call first");
  assert.deepEqual(refused.state, state);
});

test("live call guard: callback not offered/claimed until live call ends; no auto-cancel", () => {
  const line = makeLine("l1", "triage");
  const state = makeState({
    lines: [line],
    agents: [makeAgent("a1", ["triage"])],
    calls: [makeCall("live", { state: "held", caller_number: "+14155550123" })],
    callbacks: [cbRow("cb1", "l1", "+14155550123", { order_since: iso(T0) })],
  });
  assert.equal(rankEntries(state, T0).length, 0);
  assert.equal(chooseOffers(state, T0).length, 0);
  assert.equal(claimCallback(state, { callbackId: "cb1", agentId: "a1", now: T0 }).error, "number on a call");
  assert.equal(state.callbacks[0].status, "pending");
  const ended = onCallEnded(state, { callId: "live", now: s(5) });
  assert.equal(ended.state.callbacks[0].status, "pending");
  assert.equal(ended.state.calls.find((c) => c.id === "live").state, "ended");
  const ranked = rankEntries(ended.state, s(6));
  assert.equal(ranked.length, 1);
  assert.equal(ranked[0].id, "cb1");
  const claimed = claimCallback(ended.state, { callbackId: "cb1", agentId: "a1", now: s(6) });
  assert.equal(claimed.ok, true);
});

test("onCallAnswered cancels hidden typing, clears close_after_clips, cuts prompt and saves no callback", () => {
  const line = makeLine("l1", "triage");
  const state = makeState({
    lines: [line],
    calls: [
      queuedCall("c1", line, {
        caller_number: null,
        typed_mode: "entry",
        typed_digits: "415",
        typed_tries: 1,
        typed_deadline: iso(s(20)),
        typed_closing: false,
        say_active: true,
        close_after_clips: true,
      }),
    ],
  });
  const res = onCallAnswered(state, { callId: "c1", now: s(5) });
  const call = res.state.calls[0];
  assert.equal(call.typed_mode, null);
  assert.equal(call.typed_digits, "");
  assert.equal(call.typed_tries, 0);
  assert.equal(call.typed_deadline, null);
  assert.equal(call.typed_closing, false);
  assert.equal(call.close_after_clips, false);
  assert.equal(call.say_active, false);
  assert.equal(res.state.callbacks.length, 0);
  // typing does not block offers; offered while typing
  const typing = structuredClone(state);
  const offers = chooseOffers(typing, s(1));
  assert.equal(offers.length, 1);
});

test("onSayDone clears say_active; only reason ended hangs up when close_after_clips; typed deadline extends max", () => {
  const line = makeLine("l1", "triage");
  const state = makeState({
    lines: [line],
    calls: [
      queuedCall("c1", line, {
        say_active: true,
        close_after_clips: true,
        typed_mode: "entry",
        typed_deadline: iso(s(5)),
      }),
    ],
  });
  const ended = onSayDone(state, { callId: "c1", reason: "ended", now: s(10) });
  assert.equal(ended.state.calls[0].say_active, false);
  assert.equal(ended.state.calls[0].close_after_clips, false);
  assert.equal(ended.state.calls[0].typed_deadline, iso(s(18)));
  assert.equal(ended.commands[0].type, "hangup");

  const cut = onSayDone(state, { callId: "c1", reason: "cut", now: s(10) });
  assert.equal(cut.commands.some((c) => c.type === "hangup"), false);
  assert.equal(cut.state.calls[0].close_after_clips, true); // cleared by key/answer path, not cut report
  assert.equal(cut.state.calls[0].typed_deadline, iso(s(18)));
});

test("onSayDone missing/failed speaks the missing words once and waits for speech end before closing", () => {
  const line = makeLine("l1", "triage");
  const base = makeState({
    lines: [line],
    calls: [queuedCall("c1", line, { say_active: true, close_after_clips: false, say_seq: 2 })],
  });
  const missing = onSayDone(base, {
    callId: "c1",
    reason: "missing",
    sayId: "c1:say:2",
    clips: ["position_1", "callback_offer"],
    missing: ["callback_offer"],
    now: s(10),
  });
  assert.equal(missing.state.calls[0].say_active, true);
  assert.deepEqual(missing.commands, [
    {
      type: "speak_line",
      callId: "c1",
      text: "To ask for a call back, press 1.",
    },
  ]);
  const duplicate = onSayDone(missing.state, {
    callId: "c1",
    reason: "missing",
    sayId: "c1:say:2",
    clips: ["position_1", "callback_offer"],
    missing: ["callback_offer"],
    now: s(11),
  });
  assert.equal(duplicate.changed, false);
  assert.equal(duplicate.commands.length, 0);
  const spoken = onSpokenDone(missing.state, { callId: "c1", now: s(12) });
  assert.equal(spoken.state.calls[0].say_active, false);
  assert.equal(spoken.commands.length, 0);

  const closing = makeState({
    lines: [line],
    calls: [queuedCall("c1", line, { say_active: true, close_after_clips: true, say_seq: 3 })],
  });
  const failed = onSayDone(closing, {
    callId: "c1",
    reason: "failed",
    sayId: "c1:say:3",
    clips: ["callback_confirm"],
    now: s(10),
  });
  assert.equal(failed.state.calls[0].close_after_clips, true);
  assert.equal(failed.state.calls[0].say_active, true);
  assert.equal(failed.commands[0].type, "speak_line");
  assert.equal(failed.commands[0].text, "We will call you back at the number you are calling from.");
  assert.equal(failed.commands.some((c) => c.type === "hangup"), false);
  const afterSpeech = onSpokenDone(failed.state, { callId: "c1", now: s(12) });
  assert.equal(afterSpeech.state.calls[0].say_active, false);
  assert.equal(afterSpeech.state.calls[0].close_after_clips, false);
  assert.equal(afterSpeech.commands[0].type, "hangup");
});

test("tick multiple deadlines in one pass, nothing due returns changed false no save commands, offers computed; never ends calls", () => {
  const lineA = makeLine("l1", "triage");
  const lineB = makeLine("l2", "intake");
  const state = makeState({
    lines: [lineA, lineB],
    agents: [makeAgent("a1", ["triage"])],
    calls: [
      queuedCall("c1", lineA, { waiting_since: iso(s(0)), wait_entered_at: iso(s(0)), caller_number: "+14155550111" }),
      queuedCall("c2", lineB, { waiting_since: iso(s(0)), wait_entered_at: iso(s(0)), caller_number: "+14155550112" }),
    ],
    callbacks: [cbRow("cb1", "l1", "+14155550123", { order_since: iso(s(0)), scheduled_at: null })],
  });
  const res = tick(state, s(10));
  assert.equal(res.changed, true);
  assert.ok(res.commands.some((c) => c.callId === "c1"));
  assert.ok(res.commands.some((c) => c.callId === "c2"));
  assert.equal(res.state.calls.every((c) => c.state === "queued"), true);
  assert.ok(Array.isArray(res.offers));
  // Tick at s(10) first offer; no other deadline until 60s. At s(11) nothing due.
  const quiet = tick(res.state, s(11));
  assert.equal(quiet.changed, false);
  assert.equal(quiet.commands.length, 0);
});

test("recorded key / digit names and after-hours key 4 close list cutting", () => {
  const line = makeLine("l1", "triage", { business_hours: CLOSED });
  const state = makeState({ lines: [line], calls: [makeCall("c1")] });
  const routed = onRouteToLine(state, { callId: "c1", lineId: "l1", now: T0 });
  // E.164 key 4 during clips creates callback and says confirm
  const key4 = onCallerKey(routed.state, { callId: "c1", digit: "4", now: s(1) });
  assert.equal(key4.changed, true);
  assert.deepEqual(key4.commands[0].clips, ["callback_confirm"]);
  // hidden key named "pound" behaves like # in entry
  const hidden = makeState({ lines: [makeLine("l1", "triage")], calls: [queuedCall("c1", makeLine("l1", "triage"), { caller_number: null })] });
  let typed = onCallerKey(hidden, { callId: "c1", digit: "star", now: T0 }).state; // star ignored outside typing -> no change
  assert.ok(!typed.calls[0].typed_mode);
  typed = onCallerKey(hidden, { callId: "c1", digit: "1", now: T0 }).state;
  for (const d of "4155550123") typed = onTypedDigit(typed, { callId: "c1", digit: d, now: s(1) }).state;
  const pound = onTypedDigit(typed, { callId: "c1", digit: "pound", now: s(2) });
  assert.equal(pound.state.calls[0].typed_mode, "confirm");
});

test("constants match design and waitingFor excludes offered closing/closed calls", () => {
  assert.equal(DEFAULT_MAX_WAIT_S, 600);
  assert.equal(FIRST_CLIP_DELAY_MS, 10000);
  assert.equal(REPEAT_POSITION_MS, 15000);
  assert.equal(OFFER_EVERY_MS, 60000);
  assert.equal(SKIP_AFTER_DECLINE_MS, 120000);
  assert.equal(CALLBACK_RETRY_MS, 300000);
  assert.equal(CALLBACK_ANSWER_MS, 25000);
  assert.equal(MAX_ATTEMPTS, 3);
  assert.equal(TYPE_SILENCE_MS, 8000);
  assert.equal(TYPE_TRIES_MAX, 2);
  const line = makeLine("l1", "triage");
  const state = makeState({
    lines: [line],
    calls: [
      queuedCall("c1", line),
      queuedCall("c2", line, { offered_agent_id: "a1" }),
      makeCall("c3", { queue_id: null, line_id: "l1" }),
    ],
  });
  assert.equal(waitingFor(state, "l1"), 2);
  assert.equal(waitingFor(state, "l1", { excludeCallId: "c1" }), 1);
});

// ---------------------------------------------------------------------------
// Round 1 gaps and design table rows

test("isAgentSignedIn: status Offline wins over a stale signed_in flag", () => {
  const state = makeState();
  assert.equal(isAgentSignedIn(state, { status: "Offline", signed_in: true }), false);
  assert.equal(isAgentSignedIn(state, { status: "Available", signed_in: true }), true);
  assert.equal(isAgentSignedIn(state, { status: "Available", signed_in: false }), false);
  assert.equal(isAgentSignedIn(state, { status: "Away" }), true);
});

test("caller callback uses the number they called from, not destination; input state untouched", () => {
  const line = makeLine("l1", "triage");
  const state = makeState({
    lines: [line],
    calls: [
      queuedCall("c1", line, {
        caller_number: "+14155550123",
        destination_number: "+13125550999",
        caller_label: "Riley",
      }),
    ],
  });
  const before = structuredClone(state);
  const res = onCallerKey(state, { callId: "c1", digit: "1", now: T0 });
  assert.deepEqual(state, before); // pure: caller's state not changed
  assert.equal(res.changed, true);
  assert.equal(res.state.callbacks.length, 1);
  const cb = res.state.callbacks[0];
  assert.equal(cb.phone, "+14155550123");
  assert.notEqual(cb.phone, res.state.calls[0].destination_number);
  assert.equal(cb.source, "caller_id");
  assert.equal(cb.source_call_id, "c1");
  assert.equal(cb.name, "Riley");
  assert.equal(cb.reason, "Callback requested while waiting");
  assert.equal(cb.queue_id, "l1");
  assert.equal(cb.skill, "triage");
  const call = res.state.calls[0];
  assert.equal(call.typed_mode, null);
  assert.equal(call.typed_digits, "");
  assert.equal(call.typed_tries, 0);
  assert.equal(call.typed_deadline, null);
  assert.equal(call.typed_closing, false);
  assert.equal(call.callback_id, cb.id);
  assert.equal(call.disposition, "Callback requested");
  assert.equal(call.say_active, true);
  assert.equal(call.close_after_clips, true);
  assert.deepEqual(res.commands, [{ type: "say", callId: "c1", clips: ["callback_confirm"] }]);
  assert.equal(res.events[0].type, "callback_created");
});

test("caller hangs up before pressing 1 leaves no row; pressing 1 first keeps the callback even if hangup follows", () => {
  const line = makeLine("l1", "triage");
  const base = makeState({
    lines: [line],
    calls: [queuedCall("c1", line, { caller_number: "+14155550123" })],
  });
  const hungFirst = onCallEnded(base, { callId: "c1", now: s(1) });
  assert.equal(hungFirst.state.callbacks.length, 0);
  assert.equal(hungFirst.state.calls[0].state, "ended");

  const created = onCallerKey(base, { callId: "c1", digit: "1", now: s(1) });
  const ended = onCallEnded(created.state, { callId: "c1", now: s(2) });
  assert.equal(ended.state.callbacks.length, 1);
  assert.equal(ended.state.callbacks[0].status, "pending");
  assert.equal(ended.state.calls[0].state, "ended");
  assert.equal(ended.commands.some((c) => c.type === "say"), false);
  assert.equal(ended.commands.some((c) => c.type === "hangup"), false);
});

test("unanswered outbound callback never returns to a line; connected callback returns always accepted and can be offered", () => {
  const closedLine = makeLine("l1", "triage", { business_hours: CLOSED, max_waiting: 0 });
  const base = () =>
    makeState({
      lines: [closedLine],
      agents: [makeAgent("a1", ["triage"]), makeAgent("a2", ["triage"])],
      calls: [
        makeCall("cb_call", {
          state: "customer_dialing",
          queue_id: null,
          line_id: null,
          callback_id: "cb1",
          destination_number: "+14155550123",
        }),
      ],
      callbacks: [
        cbRow("cb1", "l1", "+14155550123", {
          status: "calling",
          agent_id: "a1",
          call_id: "cb_call",
          attempts: 1,
        }),
      ],
    });
  const unconnected = base();
  const refused = returnToLine(unconnected, { callId: "cb_call", now: T0 });
  assert.equal(refused.changed, false);
  assert.equal(refused.ok, false);
  assert.equal(refused.reason, "unconnected_callback");
  assert.deepEqual(refused.state, unconnected);
  assert.equal(refused.commands.length, 0);
  // It ends through onAttempt instead.
  const ended = onCallEnded(unconnected, { callId: "cb_call", agentId: "a1", now: T0 });
  assert.equal(ended.state.callbacks[0].status, "pending");
  assert.equal(ended.state.callbacks[0].next_try_at, iso(T0 + CALLBACK_RETRY_MS));
  assert.equal(ended.state.calls[0].state, "ended");

  const connected = base();
  connected.calls[0].state = "bridged";
  connected.calls[0].connected_at = iso(T0);
  connected.agents[0].status = "Busy";
  const returned = returnToLine(connected, { callId: "cb_call", now: s(1) });
  assert.equal(returned.changed, true);
  const call = returned.state.calls[0];
  assert.equal(call.state, "queued");
  assert.equal(call.queue_id, "l1");
  assert.equal(call.line_id, "l1");
  assert.equal(call.skill, "triage");
  assert.equal(call.agent_id, null);
  assert.equal(call.offered_agent_id, null);
  assert.equal(call.waiting_since, iso(s(1)));
  // A new live-call offer can be made on the same connected call to a ready agent.
  const offers = chooseOffers(returned.state, s(1));
  assert.deepEqual(offers, [{ kind: "call", id: "cb_call", lineId: "l1", agentId: "a2" }]);
});

test("overflow happens at most once even when overflow_count is a legacy string count", () => {
  const line = makeLine("l1", "triage", { max_wait_seconds: 60, overflow_queue_id: "l2" });
  const target = makeLine("l2", "intake", { priority: 3 });
  const state = makeState({
    lines: [line, target],
    agents: [makeAgent("a1", ["triage"]), makeAgent("a2", ["intake"])],
    calls: [
      queuedCall("c1", line, {
        waiting_since: iso(s(-120)),
        wait_entered_at: iso(s(-120)),
        last_offer_clip_at: iso(s(-61)),
        last_clip_at: iso(s(-61)),
        overflow_count: "1",
        overflow_queue_id: "l2",
      }),
    ],
  });
  const res = tick(state, T0);
  assert.equal(res.state.calls[0].queue_id, "l1");
  assert.equal(res.state.calls[0].overflow_count, "1");
  assert.equal(res.events.some((e) => e.type === "overflowed"), false);
  assert.deepEqual(res.commands[0].clips, ["apology", "callback_offer"]);
});

test("offerCallback keeps another agent's live offer; expired offer can be replaced; close and claim races", () => {
  const line = makeLine("l1", "triage");
  const state = makeState({
    lines: [line],
    agents: [makeAgent("a1", ["triage"]), makeAgent("a2", ["triage"])],
    callbacks: [cbRow("cb1", "l1", "+14155550123", { order_since: iso(T0) })],
  });
  const offered = offerCallback(state, "cb1", "a1", T0);
  assert.equal(offered.changed, true);
  const stolen = offerCallback(offered.state, "cb1", "a2", s(1));
  assert.equal(stolen.changed, false);
  assert.equal(stolen.state.callbacks[0].offered_agent_id, "a1");
  // After 25 s offer is expired; another offer may replace it.
  const replaced = offerCallback(offered.state, "cb1", "a2", s(26));
  assert.equal(replaced.changed, true);
  assert.equal(replaced.state.callbacks[0].offered_agent_id, "a2");
  // Expired offer does not block this agent's claim (live offer absent).
  const claimed = claimCallback(offered.state, { callbackId: "cb1", agentId: "a2", now: s(26) });
  assert.equal(claimed.ok, true);

  // Close first: offer is skipped and claim refused.
  const closed = closeCallback(state, { callbackId: "cb1", reason: "served", now: s(1) });
  assert.equal(closed.state.callbacks[0].status, "cancelled");
  assert.equal(offerCallback(closed.state, "cb1", "a1", s(2)).changed, false);
  const lateClaim = claimCallback(closed.state, { callbackId: "cb1", agentId: "a1", now: s(2) });
  assert.equal(lateClaim.ok, false);
  assert.equal(lateClaim.status, 409);
  // Claim first: close refused "end the call first"; offer skipped.
  const claimedFirst = claimCallback(state, { callbackId: "cb1", agentId: "a1", now: s(1) });
  const lateClose = closeCallback(claimedFirst.state, { callbackId: "cb1", reason: "x", now: s(2) });
  assert.equal(lateClose.ok, false);
  assert.equal(lateClose.error, "end the call first");
  assert.equal(offerCallback(claimedFirst.state, "cb1", "a2", s(2)).changed, false);
});

test("onAttempt and onAnsweredOutcome ignore rows that are not calling; claim leaves input state untouched", () => {
  const line = makeLine("l1", "triage");
  const state = makeState({
    lines: [line],
    agents: [makeAgent("a1", ["triage"])],
    callbacks: [
      cbRow("pending", "l1", "+14155550101", { status: "pending" }),
      cbRow("done", "l1", "+14155550102", { status: "completed" }),
    ],
  });
  assert.equal(onAttempt(state, { callbackId: "pending", result: "busy", now: s(1) }).changed, false);
  assert.equal(onAttempt(state, { callbackId: "done", result: "busy", now: s(1) }).changed, false);
  assert.equal(onAnsweredOutcome(state, { callbackId: "pending", disposition: "x", now: s(1) }).changed, false);
  const before = structuredClone(state);
  const claimed = claimCallback(state, { callbackId: "pending", agentId: "a1", now: s(1) });
  assert.deepEqual(state, before);
  assert.deepEqual(claimed.commands, [{ type: "dialCallback", callbackId: "pending", agentId: "a1" }]);
  assert.equal(claimed.state.callbacks.find((c) => c.id === "pending").status, "calling");
  assert.equal(claimed.state.agents[0].status, "Busy");
});

test("full at entry hidden caller: once-only closing clips, typed_closing accept confirm+hangup or fail closing+hangup; clip_played emitted", () => {
  const line = makeLine("l1", "triage", { max_waiting: 1 });
  const base = () =>
    makeState({
      lines: [line],
      calls: [
        queuedCall("c1", line, { caller_number: "+14155550111" }),
        makeCall("c2", { caller_number: null }),
      ],
    });
  const routed = onRouteToLine(base(), { callId: "c2", lineId: "l1", now: T0 });
  assert.deepEqual(routed.commands[2].clips, ["line_full", "type_number_offer", "closing"]);
  assert.ok(routed.events.some((e) => e.type === "line_full"));
  assert.ok(routed.events.some((e) => e.type === "clip_played"));
  assert.equal(routed.state.calls.find((c) => c.id === "c2").queue_id, null);
  // list end first: hangup
  const ended = onSayDone(routed.state, { callId: "c2", reason: "ended", now: s(1) });
  assert.equal(ended.commands[0].type, "hangup");
  // no repeat on tick
  const quiet = tick(routed.state, s(100));
  assert.equal(quiet.commands.some((c) => c.callId === "c2"), false);

  // key 1 during clips starts typing with typed_closing=true and cuts closing
  let state = onCallerKey(routed.state, { callId: "c2", digit: "1", now: s(2) }).state;
  assert.equal(state.calls.find((c) => c.id === "c2").typed_closing, true);
  assert.equal(state.calls.find((c) => c.id === "c2").close_after_clips, false);
  // accept path: valid number -> readback -> 1 -> confirm -> hangup
  for (const d of "4155550123") state = onTypedDigit(state, { callId: "c2", digit: d, now: s(3) }).state;
  state = onTypedDigit(state, { callId: "c2", digit: "#", now: s(4) }).state;
  assert.equal(state.calls.find((c) => c.id === "c2").typed_mode, "confirm");
  const accepted = onTypedDigit(state, { callId: "c2", digit: "1", now: s(5) });
  assert.equal(accepted.state.calls.find((c) => c.id === "c2").close_after_clips, true);
  assert.equal(accepted.state.callbacks[0].source, "caller_typed");
  assert.deepEqual(accepted.commands[0].clips, ["callback_confirm"]);
  const hung = onSayDone(accepted.state, { callId: "c2", reason: "ended", now: s(7) });
  assert.equal(hung.commands[0].type, "hangup");

  // fail path: two bad tries -> number_not_ok + closing -> hangup
  let failing = onCallerKey(routed.state, { callId: "c2", digit: "4", now: s(2) }).state;
  for (const d of "911") failing = onTypedDigit(failing, { callId: "c2", digit: d, now: s(3) }).state;
  failing = onTypedDigit(failing, { callId: "c2", digit: "#", now: s(4) }).state;
  for (const d of "411") failing = onTypedDigit(failing, { callId: "c2", digit: d, now: s(5) }).state;
  const bad = onTypedDigit(failing, { callId: "c2", digit: "#", now: s(6) });
  assert.deepEqual(bad.commands[0].clips, ["number_not_ok", "closing"]);
  assert.equal(bad.state.calls.find((c) => c.id === "c2").close_after_clips, true);
  const gone = onSayDone(bad.state, { callId: "c2", reason: "ended", now: s(7) });
  assert.equal(gone.commands[0].type, "hangup");
});

test("no staff at entry: no_staff clip, then 10 s position+offer, repeat every 60 s; hidden key 1 types in line", () => {
  const line = makeLine("l1", "triage");
  const state = makeState({
    lines: [line],
    agents: [makeAgent("a1", ["triage"], { signed_in: false })],
    calls: [makeCall("c1")],
  });
  const routed = onRouteToLine(state, { callId: "c1", lineId: "l1", now: T0 });
  assert.deepEqual(routed.commands[2].clips, ["no_staff_offer"]);
  assert.equal(routed.state.calls[0].queue_id, "l1");
  assert.equal(routed.state.calls[0].wait_entered_at, iso(T0));
  assert.ok(routed.events.some((e) => e.type === "clip_played"));
  let cursor = onSayDone(routed.state, { callId: "c1", reason: "ended", now: s(2) }).state;
  assert.equal(tick(cursor, s(9)).changed, false);
  const first = tick(cursor, s(10));
  assert.deepEqual(first.commands.find((c) => c.callId === "c1").clips, ["position_1", "callback_offer"]);
  cursor = onSayDone(first.state, { callId: "c1", reason: "ended", now: s(11) }).state;
  assert.equal(tick(cursor, s(69)).commands.some((c) => c.callId === "c1"), false);
  const repeat = tick(cursor, s(70));
  assert.deepEqual(repeat.commands.find((c) => c.callId === "c1").clips, ["callback_offer"]);

  const hiddenState = makeState({
    lines: [line],
    agents: [],
    calls: [queuedCall("c2", line, { caller_number: null, wait_entered_at: iso(T0) })],
  });
  const typed = onCallerKey(hiddenState, { callId: "c2", digit: "1", now: s(1) });
  const hiddenCall = typed.state.calls[0];
  assert.equal(hiddenCall.typed_mode, "entry");
  assert.equal(hiddenCall.queue_id, "l1");
  assert.equal(hiddenCall.waiting_since, iso(T0));
  assert.equal(hiddenCall.typed_closing, false);
  assert.deepEqual(typed.commands[0].clips, ["type_number_prompt"]);
});

test("already-open request in an open line hears position + callback_already at 10 s; presses stay in line with no second row", () => {
  const line = makeLine("l1", "triage");
  const state = makeState({
    lines: [line],
    calls: [queuedCall("c1", line, { waiting_since: iso(T0), wait_entered_at: iso(T0) })],
    callbacks: [cbRow("cb1", "l1", "+14155550123")],
  });
  const first = tick(state, s(10));
  assert.deepEqual(first.commands.find((c) => c.callId === "c1").clips, ["position_1", "callback_already"]);
  let cursor = onSayDone(first.state, { callId: "c1", reason: "ended", now: s(11) }).state;
  const press1 = onCallerKey(cursor, { callId: "c1", digit: "1", now: s(12) });
  assert.deepEqual(press1.commands[0].clips, ["callback_already"]);
  const press2 = onCallerKey(press1.state, { callId: "c1", digit: "1", now: s(13) });
  assert.deepEqual(press2.commands[0].clips, ["callback_hangup_ask"]);
  assert.equal(press2.commands.some((c) => c.type === "hangup"), false);
  assert.equal(press2.state.calls[0].state, "queued");
  assert.equal(press2.state.calls[0].queue_id, "l1");
  assert.equal(press2.state.callbacks.length, 1);
  assert.equal(press2.state.callbacks[0].asked_count, 3);
  // still gets next regular offer after the clip ends
  cursor = onSayDone(press2.state, { callId: "c1", reason: "ended", now: s(14) }).state;
  cursor.calls[0].last_offer_clip_at = iso(s(10));
  cursor.calls[0].last_clip_at = iso(s(10));
  const repeat = tick(cursor, s(70));
  assert.deepEqual(repeat.commands.find((c) => c.callId === "c1").clips, ["callback_already"]);
});

test("staff Answer after hidden Accept cuts confirm, keeps callback, live source_call_id guard blocks offer/claim until call ends", () => {
  const line = makeLine("l1", "triage");
  const base = makeState({
    lines: [line],
    agents: [makeAgent("a1", ["triage"]), makeAgent("a2", ["triage"])],
    calls: [queuedCall("c1", line, { caller_number: null, waiting_since: iso(T0), wait_entered_at: iso(T0) })],
  });
  let state = onCallerKey(base, { callId: "c1", digit: "1", now: T0 }).state;
  for (const d of "4155550123") state = onTypedDigit(state, { callId: "c1", digit: d, now: s(1) }).state;
  state = onTypedDigit(state, { callId: "c1", digit: "#", now: s(2) }).state;
  const accepted = onTypedDigit(state, { callId: "c1", digit: "1", now: s(3) });
  const saved = accepted;
  assert.equal(saved.state.callbacks[0].status, "pending");
  assert.equal(saved.state.callbacks[0].source_call_id, "c1");
  // Staff Answer arrives after save, during confirm: confirm is cut, callback stays.
  const answered = onCallAnswered(saved.state, { callId: "c1", now: s(5) });
  assert.equal(answered.state.callbacks.length, 1);
  assert.equal(answered.state.callbacks[0].status, "pending");
  assert.equal(answered.state.calls[0].say_active, false);
  assert.equal(answered.state.calls[0].close_after_clips, false);
  assert.equal(answered.state.calls[0].disposition, "Callback requested");
  // Live source_call_id guard keeps the callback unranked/unoffered/unclaimed while the call is live.
  const answeredState = answered.state;
  answeredState.calls[0].state = "bridged";
  answeredState.calls[0].connected_at = iso(s(5));
  answeredState.calls[0].agent_id = "a1";
  answeredState.agents[0].status = "Busy";
  assert.equal(rankEntries(answeredState, s(6)).some((e) => e.id === saved.state.callbacks[0].id), false);
  assert.equal(chooseOffers(answeredState, s(6)).some((o) => o.kind === "callback"), false);
  const blocked = claimCallback(answeredState, {
    callbackId: saved.state.callbacks[0].id,
    agentId: "a1",
    now: s(6),
  });
  assert.equal(blocked.ok, false);
  assert.equal(blocked.error, "not ready");
  const blockedReadyAgent = claimCallback(answeredState, {
    callbackId: saved.state.callbacks[0].id,
    agentId: "a2",
    now: s(6),
  });
  assert.equal(blockedReadyAgent.ok, false);
  assert.equal(blockedReadyAgent.error, "number on a call");
  // When the live call ends, the callback becomes eligible.
  const ended = onCallEnded(answeredState, { callId: "c1", agentId: "a1", now: s(7) });
  assert.equal(ended.state.agents.find((a) => a.id === "a1").status, "Available");
  assert.equal(rankEntries(ended.state, s(8)).some((e) => e.kind === "callback"), true);
  const claimed = claimCallback(ended.state, {
    callbackId: saved.state.callbacks[0].id,
    agentId: "a1",
    now: s(8),
  });
  assert.equal(claimed.ok, true);
  assert.equal(claimed.state.callbacks[0].attempts, 1);
});

test("typing key resets the 8 s voice deadline; key first avoids timeout, tick first counts a failed try", () => {
  const line = makeLine("l1", "triage");
  const base = makeState({
    lines: [line],
    calls: [queuedCall("c1", line, { caller_number: null })],
  });
  let state = onCallerKey(base, { callId: "c1", digit: "1", now: T0 }).state;
  state = onSayDone(state, { callId: "c1", reason: "ended", now: s(2) }).state;
  assert.equal(state.calls[0].typed_deadline, iso(s(10)));
  const digit = onTypedDigit(state, { callId: "c1", digit: "4", now: s(8) });
  assert.equal(digit.state.calls[0].typed_deadline, iso(s(16)));
  assert.equal(tick(digit.state, s(10)).changed, false);
  const timedOut = tick(digit.state, s(16));
  assert.equal(timedOut.changed, true);
  assert.equal(timedOut.state.calls[0].typed_tries, 2);
  assert.deepEqual(timedOut.commands[0].clips, ["type_number_prompt"]);
});

test("onCallEnded during hidden typing saves no callback from partial digits", () => {
  const line = makeLine("l1", "triage");
  const state = makeState({
    lines: [line],
    calls: [queuedCall("c1", line, { caller_number: null })],
  });
  let cursor = onCallerKey(state, { callId: "c1", digit: "1", now: T0 }).state;
  for (const d of "415") cursor = onTypedDigit(cursor, { callId: "c1", digit: d, now: s(1) }).state;
  assert.equal(cursor.calls[0].typed_mode, "entry");
  const ended = onCallEnded(cursor, { callId: "c1", now: s(2) });
  assert.equal(ended.state.callbacks.length, 0);
  assert.equal(ended.state.calls[0].state, "ended");
  assert.equal(ended.state.calls[0].typed_mode, null);
  assert.equal(ended.state.calls[0].say_active, false);
});

test("overnight callbacks all start order at line opening time, never last night's time, and askedAt keeps waiting_since", () => {
  const line = makeLine("l1", "triage", {
    business_hours: { days: [4], open: "10:00", close: "12:00", timezone: "UTC" },
  });
  const openMs = Date.parse("2026-12-24T10:00:00.000Z");
  const beforeOpen = makeState({
    lines: [line],
    agents: [makeAgent("a1", ["triage"])],
    callbacks: [
      cbRow("cb_overnight", "l1", "+14155550123", {
        waiting_since: iso(openMs - 14 * 3600000),
        order_since: null,
      }),
      cbRow("cb_sched", "l1", "+14155550124", {
        waiting_since: iso(openMs - 14 * 3600000),
        order_since: null,
        scheduled_at: iso(openMs + 1000),
      }),
    ],
  });
  assert.equal(tick(beforeOpen, openMs - 1000).changed, false);
  assert.equal(rankEntries(beforeOpen, openMs - 1000).length, 0);
  const opened = tick(beforeOpen, openMs);
  const overnight = opened.state.callbacks.find((c) => c.id === "cb_overnight");
  assert.equal(overnight.order_since, iso(openMs));
  assert.equal(opened.state.callbacks.find((c) => c.id === "cb_sched").order_since, null);
  const ranked = rankEntries(opened.state, openMs);
  assert.equal(ranked.length, 1);
  assert.equal(ranked[0].id, "cb_overnight");
  assert.equal(ranked[0].clock, iso(openMs));
  assert.equal(ranked[0].askedAt, iso(openMs - 14 * 3600000));
  assert.equal(ranked[0].overdue, false);
});

test("reopenFailed puts a failed row back in the normal claim path; failed waits for reopen or close", () => {
  const line = makeLine("l1", "triage");
  const state = makeState({
    lines: [line],
    agents: [makeAgent("a1", ["triage"])],
    callbacks: [
      cbRow("cb1", "l1", "+14155550123", {
        status: "failed",
        attempts: 3,
        last_error: "no_answer",
        ended_at: iso(s(10)),
      }),
    ],
  });
  assert.equal(rankEntries(state, s(30)).length, 0);
  assert.equal(claimCallback(state, { callbackId: "cb1", agentId: "a1", now: s(30) }).error, "not due");
  const reopened = reopenFailed(state, { callbackId: "cb1", now: s(30) });
  assert.equal(reopened.state.callbacks[0].status, "pending");
  assert.equal(reopened.state.callbacks[0].attempts, 0);
  assert.equal(rankEntries(reopened.state, s(30)).some((e) => e.id === "cb1"), true);
  const claimed = claimCallback(reopened.state, { callbackId: "cb1", agentId: "a1", now: s(31) });
  assert.equal(claimed.ok, true);
  assert.equal(claimed.state.callbacks[0].attempts, 1);
});

test("tick reads stored times only: deterministic, input not mutated, no wall clock/storage/network/timers in lib/lines.mjs", () => {
  const line = makeLine("l1", "triage");
  const state = makeState({
    lines: [line],
    agents: [makeAgent("a1", ["triage"])],
    calls: [
      queuedCall("c1", line, { waiting_since: iso(T0), wait_entered_at: iso(T0) }),
      queuedCall("c2", line, { waiting_since: iso(s(1)), wait_entered_at: iso(s(1)), caller_number: null }),
    ],
    callbacks: [cbRow("cb1", "l1", "+14155550123", { order_since: iso(T0) })],
  });
  const snapshot = structuredClone(state);
  const a = tick(state, s(10));
  assert.deepEqual(state, snapshot);
  const b = tick(state, s(10));
  assert.deepEqual(a, b);
  assert.equal(a.commands.some((c) => c.type === "say"), true);
  const source = fs
    .readFileSync(new URL("../lib/lines.mjs", import.meta.url), "utf8")
    .replace(/\/\/.*$/gm, "")
    .replace(/\/\*[\s\S]*?\*\//g, "");
  assert.equal(/\bDate\.now\s*\(/.test(source), false, "Date.now()");
  assert.equal(/\bsetTimeout\s*\(|\bsetInterval\s*\(/.test(source), false, "timers");
  assert.equal(/\bfetch\s*\(|node:https?|node:net/.test(source), false, "network");
  assert.equal(/node:fs|\bwriteFile|\breadFile|localStorage|sessionStorage/.test(source), false, "storage");
});

test("ten calls ending together release everyone and return offers for all freed agents", () => {
  const line = makeLine("l1", "triage");
  const agents = Array.from({ length: 4 }, (_, i) =>
    makeAgent(`a${i + 1}`, ["triage"], { status: "Busy" }),
  );
  const calls = Array.from({ length: 10 }, (_, i) =>
    makeCall(`call${i + 1}`, {
      state: i < 4 ? "bridged" : "queued",
      agent_id: i < 4 ? `a${i + 1}` : null,
      connected_at: i < 4 ? iso(s(1)) : null,
      disposition: i < 4 ? "Resolved" : null,
      queue_id: i < 4 ? null : "l1",
      line_id: "l1",
      waiting_since: i < 4 ? undefined : iso(T0),
      wait_entered_at: i < 4 ? undefined : iso(T0),
      caller_number: `+141555501${String(10 + i).padStart(2, "0")}`,
    }),
  );
  let state = makeState({ lines: [line], agents, calls });
  for (let i = 1; i <= 4; i += 1) {
    state = onCallEnded(state, { callId: `call${i}`, agentId: `a${i}`, now: s(10) }).state;
  }
  const ended = onCallEnded(state, { callId: "call5", agentId: null, now: s(10) });
  assert.equal(ended.state.agents.every((a) => a.status === "Available"), true);
  assert.equal(ended.state.agents.every((a) => a.ready_since === iso(s(10))), true);
  assert.equal(ended.offers.length, 4);
  assert.equal(new Set(ended.offers.map((o) => o.agentId)).size, 4);
  assert.equal(ended.state.calls.filter((c) => c.state === "ended").length, 5);
});


// ---------------------------------------------------------------------------
// Design table rows: offer withdrawal, transfer return guard, recording hook,
// ten caller schedule, overnight callbacks vs live callers

test("E.164 key 1 withdraws a live offer and leaves the waiting line in one change", () => {
  const line = makeLine("l1", "triage");
  const state = makeState({
    lines: [line],
    agents: [makeAgent("a1", ["triage"])],
    calls: [
      queuedCall("c1", line, {
        caller_number: "+14155550123",
        offered_agent_id: "a1",
        offer_expires_at: iso(s(25)),
      }),
    ],
  });
  const res = onCallerKey(state, { callId: "c1", digit: "1", now: T0 });
  assert.equal(res.changed, true);
  const call = res.state.calls[0];
  assert.equal(call.offered_agent_id, null);
  assert.equal(call.offer_expires_at, null);
  assert.equal(call.queue_id, null);
  assert.equal(call.line_id, "l1");
  assert.equal(call.callback_id, res.state.callbacks[0].id);
  assert.deepEqual(res.commands[0].clips, ["callback_confirm"]);
  assert.equal(waitingFor(res.state, "l1"), 0);
  assert.equal(rankEntries(res.state, T0).some((e) => e.id === "c1"), false);
  assert.deepEqual(chooseOffers(res.state, T0), []);
});

test("returnToLine refuses an unconnected callback call even after a failed attempt changed the row to pending", () => {
  const line = makeLine("l1", "triage");
  const state = makeState({
    lines: [line],
    agents: [makeAgent("a1", ["triage"], { status: "Busy" })],
    calls: [
      makeCall("cb_call", {
        state: "customer_dialing",
        agent_id: "a1",
        callback_id: "cb1",
        destination_number: "+14155550123",
      }),
    ],
    callbacks: [
      cbRow("cb1", "l1", "+14155550123", {
        status: "calling",
        agent_id: "a1",
        attempts: 1,
        call_id: "cb_call",
      }),
    ],
  });
  const attempted = onAttempt(state, { callbackId: "cb1", result: "no_answer", now: s(1) });
  assert.equal(attempted.state.callbacks[0].status, "pending");
  assert.equal(attempted.state.callbacks[0].call_id, null);
  const refused = returnToLine(attempted.state, { callId: "cb_call", now: s(2) });
  assert.equal(refused.changed, false);
  assert.equal(refused.ok, false);
  assert.equal(refused.reason, "unconnected_callback");
  assert.equal(refused.state.calls[0].state, "customer_dialing");
  assert.equal(refused.commands.length, 0);
});

test("recording notice pending on route plays its clip first in the line list and blocks clips until it ends or its deadline passes", () => {
  const closedLine = makeLine("l1", "triage", { business_hours: CLOSED });
  const closedState = makeState({
    lines: [closedLine],
    calls: [
      makeCall("c1", {
        recording_notice_pending: { clip: "recording_notice", until: iso(s(30)) },
      }),
    ],
  });
  const routed = onRouteToLine(closedState, { callId: "c1", lineId: "l1", now: T0 });
  assert.equal(routed.commands[0].type, "openStream");
  assert.equal(routed.commands[1].type, "hold");
  assert.deepEqual(routed.commands[2].clips, [
    "recording_notice",
    "after_hours",
    "callback_offer",
    "closing",
  ]);
  assert.equal(routed.state.calls[0].close_after_clips, true);
  const done = onSayDone(routed.state, { callId: "c1", reason: "ended", now: s(5) });
  assert.equal(Boolean(done.state.calls[0].recording_notice_pending), false);
  assert.equal(done.commands[0].type, "hangup");

  const openLine = makeLine("l2", "triage");
  const openState = makeState({
    lines: [openLine],
    calls: [
      makeCall("c2", {
        recording_notice_pending: { clip: "recording_notice", until: iso(s(30)) },
      }),
    ],
  });
  const entered = onRouteToLine(openState, { callId: "c2", lineId: "l2", now: T0 });
  assert.equal(entered.commands.some((c) => c.type === "say"), false);
  assert.equal(tick(entered.state, s(10)).changed, false);
  assert.equal(tick(entered.state, s(29)).changed, false);
  const expired = tick(entered.state, s(30));
  assert.equal(expired.changed, true);
  assert.equal(Boolean(expired.state.calls[0].recording_notice_pending), false);
  assert.deepEqual(expired.commands[0].clips, ["position_1", "callback_offer"]);

  // A route arriving after the notice deadline clears it and uses the normal list.
  const late = onRouteToLine(closedState, { callId: "c1", lineId: "l1", now: s(31) });
  assert.deepEqual(late.commands[2].clips, ["after_hours", "callback_offer", "closing"]);
  assert.equal(Boolean(late.state.calls[0].recording_notice_pending), false);
});

test("ten callers and four staff keep right order through offers and ends, with overdue jump", () => {
  const line = makeLine("l1", "triage", { priority: 5, max_wait_seconds: 60 });
  const agents = Array.from({ length: 4 }, (_, i) =>
    makeAgent(`a${i + 1}`, { triage: 5 }, { ready_since: iso(T0 - 10000) }),
  );
  const calls = Array.from({ length: 10 }, (_, i) => {
    const at = i === 5 ? s(-120) : s(i);
    return queuedCall(`c${i}`, line, {
      waiting_since: iso(at),
      wait_entered_at: iso(at),
      caller_number: `+1415555${String(2000 + i).padStart(4, "0")}`,
    });
  });
  let state = makeState({ lines: [line], agents, calls });
  const ranked = rankEntries(state, s(10));
  assert.deepEqual(
    ranked.map((e) => e.id),
    ["c5", "c0", "c1", "c2", "c3", "c4", "c6", "c7", "c8", "c9"],
  );
  assert.equal(ranked[0].overdue, true);
  assert.equal(ranked[1].overdue, false);

  const rounds = [
    ["c5", "c0", "c1", "c2"],
    ["c3", "c4", "c6", "c7"],
    ["c8", "c9"],
  ];
  let nowMs = s(10);
  for (const expected of rounds) {
    const offers = chooseOffers(state, nowMs);
    assert.deepEqual(offers.map((o) => o.id), expected);
    assert.equal(new Set(offers.map((o) => o.agentId)).size, offers.length);
    for (const offer of offers) {
      const call = state.calls.find((c) => c.id === offer.id);
      call.offered_agent_id = offer.agentId;
      call.offer_expires_at = iso(nowMs + CALLBACK_ANSWER_MS);
    }
    // Each offered caller answers and finishes wrap-up together.
    for (const offer of offers) {
      const call = state.calls.find((c) => c.id === offer.id);
      call.state = "bridged";
      call.agent_id = offer.agentId;
      call.connected_at = iso(nowMs);
      call.offered_agent_id = null;
      call.offer_expires_at = null;
      call.disposition = "Resolved";
      state.agents.find((a) => a.id === offer.agentId).status = "Busy";
    }
    for (const offer of offers) {
      state = onCallEnded(state, { callId: offer.id, agentId: offer.agentId, now: nowMs + 5 }).state;
    }
    nowMs += 10;
  }
  assert.equal(chooseOffers(state, nowMs).length, 0);
});

test("eight overnight callbacks get opening time order, wait ahead of three live callers with two staff, and are not overdue", () => {
  const open = Date.parse("2026-12-24T10:00:00.000Z");
  const day = new Date(open).getUTCDay();
  const line = makeLine("l1", "triage", {
    priority: 5,
    max_wait_seconds: 600,
    business_hours: { days: [day], open: "10:00", close: "12:00", timezone: "UTC" },
  });
  const callbacks = Array.from({ length: 8 }, (_, i) =>
    cbRow(`cb${i}`, "l1", `+1415555${String(3000 + i).padStart(4, "0")}`, {
      waiting_since: iso(open - (8 - i) * 3600000),
      created_at: iso(open - (8 - i) * 3600000),
      order_since: null,
    }),
  );
  const calls = Array.from({ length: 3 }, (_, i) =>
    queuedCall(`live${i}`, line, {
      waiting_since: iso(open + 5000 + i * 1000),
      wait_entered_at: iso(open + 5000 + i * 1000),
      caller_number: `+1415555${String(4000 + i).padStart(4, "0")}`,
    }),
  );
  const agents = [
    makeAgent("a1", { triage: 9 }),
    makeAgent("a2", { triage: 5 }),
  ];
  let state = makeState({ lines: [line], agents, calls, callbacks });
  assert.equal(tick(state, open - 1000).changed, false);
  const opened = tick(state, open);
  assert.equal(opened.changed, true);
  for (const cb of opened.state.callbacks) {
    assert.equal(cb.order_since, iso(open));
  }
  const ranked = rankEntries(opened.state, open + 6000);
  assert.deepEqual(
    ranked.map((e) => e.id),
    ["cb0", "cb1", "cb2", "cb3", "cb4", "cb5", "cb6", "cb7", "live0", "live1", "live2"],
  );
  assert.equal(ranked.every((e) => e.overdue === false), true);
  assert.equal(ranked[0].clock, iso(open));
  assert.equal(ranked[0].askedAt, iso(open - 8 * 3600000));
  state = opened.state;

  let nowMs = open + 7000;
  // Four pairs of callbacks are offered and fail once; the live callers never jump ahead
  // while a due callback remains. After all eight wait for retry, the live callers are offered.
  for (let round = 0; round < 4; round += 1) {
    const offers = chooseOffers(state, nowMs);
    assert.equal(offers.length, 2);
    assert.equal(offers.every((o) => o.kind === "callback"), true);
    assert.deepEqual(offers.map((o) => o.id), [`cb${round * 2}`, `cb${round * 2 + 1}`]);
    assert.equal(rankEntries(state, nowMs)[0].kind, "callback");
    for (const offer of offers) {
      const off = offerCallback(state, offer.id, offer.agentId, nowMs);
      assert.equal(off.changed, true);
      state = off.state;
    }
    for (const offer of offers) {
      const claimed = claimCallback(state, {
        callbackId: offer.id,
        agentId: offer.agentId,
        now: nowMs + 1,
      });
      assert.equal(claimed.ok, true);
      state = claimed.state;
    }
    for (const offer of offers) {
      const attempt = onAttempt(state, {
        callbackId: offer.id,
        result: "no_answer",
        now: nowMs + 2,
      });
      state = attempt.state;
    }
    nowMs += 10;
  }
  const afterCallbacks = rankEntries(state, nowMs);
  assert.deepEqual(afterCallbacks.map((e) => e.id), ["live0", "live1", "live2"]);
  assert.equal(afterCallbacks.every((e) => e.overdue === false), true);
  const liveOffers = chooseOffers(state, nowMs);
  assert.deepEqual(liveOffers.map((o) => o.kind), ["call", "call"]);
  assert.deepEqual(liveOffers.map((o) => o.id), ["live0", "live1"]);
});

// ---------------------------------------------------------------------------
// 200-random-caller property test for a made-up day

test("200 random callers over a made-up day keep order, offers, callbacks, clips and stream rules", () => {
  const DAY_START = T0;
  const DAY_SECONDS = 3000;
  const ARRIVAL_WINDOW_S = 1200;
  const day = new Date(DAY_START).getUTCDay();
  const OPEN_HOURS = {
    days: [day],
    open: "15:00",
    close: "18:00",
    timezone: "UTC",
  };
  const lines = [
    makeLine("l1", "triage", {
      priority: 5,
      max_wait_seconds: 45,
      max_waiting: 6,
      overflow_queue_id: "l2",
      business_hours: OPEN_HOURS,
    }),
    makeLine("l2", "intake", {
      priority: 3,
      max_wait_seconds: 60,
      max_waiting: 3,
      overflow_queue_id: null,
      business_hours: OPEN_HOURS,
    }),
    makeLine("l3", "billing", {
      priority: 1,
      max_wait_seconds: 70,
      max_waiting: null,
      overflow_queue_id: null,
      business_hours: CLOSED,
    }),
    makeLine("l4", "general", {
      priority: 0,
      max_wait_seconds: 50,
      max_waiting: null,
      overflow_queue_id: null,
      business_hours: OPEN_HOURS,
    }),
  ];
  const agents = [
    makeAgent("a1", { triage: 8 }),
    makeAgent("a2", { triage: 4 }),
    makeAgent("a3", { intake: 7 }),
    makeAgent("a4", { triage: 5, intake: 5 }),
    makeAgent("a5", { intake: 4 }),
  ];

  let rngState = 0x5eed1234;
  const rng = () => {
    rngState = (Math.imul(rngState, 1664525) + 1013904223) >>> 0;
    return rngState / 4294967296;
  };
  const randInt = (lo, hi) => lo + Math.floor(rng() * (hi - lo + 1));
  const chance = (p) => rng() < p;
  const phonePool = Array.from(
    { length: 24 },
    (_, i) => `+1415555${String(1000 + i)}`,
  );

  const callers = [];
  for (let i = 0; i < 200; i += 1) {
    const id = `call${i}`;
    const arrivalSec = randInt(0, ARRIVAL_WINDOW_S);
    const lineRoll = rng();
    const lineId =
      lineRoll < 0.42 ? "l1" : lineRoll < 0.64 ? "l2" : lineRoll < 0.8 ? "l3" : "l4";
    const phoneRoll = rng();
    let phone;
    if (phoneRoll < 0.16) phone = null;
    else if (phoneRoll < 0.2) phone = `+1911555${String(1000 + randInt(0, 20))}`;
    else phone = phonePool[randInt(0, phonePool.length - 1)];
    const pressSec = chance(0.48) ? arrivalSec + randInt(1, 18) : null;
    const pressDigit = pressSec == null ? null : chance(0.5) ? "1" : "4";
    let hangupSec = chance(0.78) ? arrivalSec + randInt(14, 110) : null;
    if (hangupSec != null && pressSec != null && hangupSec <= pressSec + 1) {
      hangupSec = pressSec + randInt(2, 20);
    }
    let digits = null;
    let confirmChoice = null;
    if (phone === null) {
      const digitRoll = rng();
      if (digitRoll < 0.55) {
        digits = phonePool[randInt(0, phonePool.length - 1)].slice(2);
      } else if (digitRoll < 0.72) {
        digits = `1${phonePool[randInt(0, phonePool.length - 1)].slice(2)}`;
      } else if (digitRoll < 0.84) {
        digits = `${["212", "312", "415", "646"][randInt(0, 3)]}555${String(
          randInt(0, 9999),
        ).padStart(4, "0")}`;
      } else {
        digits = ["911", "411", "9005550123", "9765550123", "4115550123"][
          randInt(0, 4)
        ];
      }
      const confirmRoll = rng();
      confirmChoice = confirmRoll < 0.72 ? "1" : confirmRoll < 0.9 ? "2" : "wait";
    }
    callers.push({
      id,
      lineId,
      phone,
      hidden: phone === null,
      arrivalSec,
      pressSec,
      pressDigit,
      hangupSec,
      digits,
      confirmChoice,
      digitIndex: 0,
    });
  }

  let state = makeState({ lines, agents, calls: [] });
  const events = [];
  let seq = 0;
  const schedule = (atMs, kind, data = {}) => {
    events.push({ atMs, seq: seq++, kind, ...data });
  };
  const takeDue = (nowMs) => {
    const due = [];
    const rest = [];
    for (const item of events) {
      (item.atMs <= nowMs ? due : rest).push(item);
    }
    events.length = 0;
    events.push(...rest);
    due.sort((a, b) => a.atMs - b.atMs || a.seq - b.seq);
    return due;
  };

  for (const caller of callers) {
    schedule(DAY_START + caller.arrivalSec * 1000, "arrive", { caller });
    if (caller.pressSec != null) {
      schedule(DAY_START + caller.pressSec * 1000, "press", { caller });
    }
    if (caller.hangupSec != null) {
      schedule(DAY_START + caller.hangupSec * 1000, "hangup", { caller });
    }
  }
  for (let sec = randInt(20, 40); sec < DAY_SECONDS; sec += randInt(18, 45)) {
    schedule(DAY_START + sec * 1000, "staffChange");
  }
  schedule(DAY_START + 900 * 1000, "lineHours", { lineId: "l1", closed: true });
  schedule(DAY_START + 1100 * 1000, "lineHours", { lineId: "l1", closed: false });
  schedule(DAY_START + 1000 * 1000, "lineHours", { lineId: "l2", closed: true });
  schedule(DAY_START + 1150 * 1000, "lineHours", { lineId: "l2", closed: false });

  const stats = {
    routed: 0,
    entered: 0,
    closedRoutes: 0,
    fullRoutes: 0,
    noStaff: 0,
    overflows: 0,
    presses: 0,
    typingStarts: 0,
    typedHashes: 0,
    confirmKeys: 0,
    callbacksSaved: 0,
    typedCallbacks: 0,
    callOffers: 0,
    callOfferExpired: 0,
    answered: 0,
    finished: 0,
    callbackOffers: 0,
    claims: 0,
    declines: 0,
    attempts: 0,
    answeredCb: 0,
    callerHangups: 0,
    sayDones: 0,
    sayHangups: 0,
    staffChanges: 0,
    lineChanges: 0,
    ticksChanged: 0,
    ticksUnchanged: 0,
    duplicateKeyPresses: 0,
  };

  const createdCallIds = new Set();
  const routedIds = new Set();
  const sayVersion = new Map();

  const findCall = (id) => state.calls.find((call) => call.id === id) ?? null;
  const findCallback = (id) =>
    (state.callbacks ?? []).find((callback) => callback.id === id) ?? null;

  const applyCommands = (res, nowMs) => {
    for (const cmd of res.commands ?? []) {
      if (cmd.type !== "say") continue;
      const version = (sayVersion.get(cmd.callId) ?? 0) + 1;
      sayVersion.set(cmd.callId, version);
      schedule(nowMs + 1000, "sayDone", {
        callId: cmd.callId,
        version,
      });
    }
  };

  const commitResult = (res, nowMs) => {
    state = res.state;
    applyCommands(res, nowMs);
  };

  const resultKeys = (res) => {
    for (const ev of res.events ?? []) {
      if (ev.type === "callback_duplicate") stats.duplicateKeyPresses += 1;
    }
  };

  const onEvent = (ev, nowMs) => {
    if (ev.kind === "arrive") {
      const { caller } = ev;
      const arrived = structuredClone(state);
      arrived.calls.push(
        makeCall(caller.id, {
          state: "ivr",
          caller_number: caller.phone,
          created_at: iso(nowMs),
          line_id: caller.lineId,
        }),
      );
      state = arrived;
      const useAfterHours = caller.lineId === "l3" && chance(0.1);
      const res = useAfterHours
        ? afterHours(state, { callId: caller.id, lineId: caller.lineId, now: nowMs })
        : onRouteToLine(state, {
            callId: caller.id,
            lineId: caller.lineId,
            now: nowMs,
          });
      assert.equal(res.commands[0]?.type, "openStream");
      assert.equal(res.commands[0]?.callId, caller.id);
      assert.equal(res.commands[1]?.type, "hold");
      assert.equal(res.commands[1]?.callId, caller.id);
      createdCallIds.add(caller.id);
      routedIds.add(caller.id);
      stats.routed += 1;
      if (res.events.some((e) => e.type === "line_closed")) stats.closedRoutes += 1;
      if (res.events.some((e) => e.type === "line_full")) stats.fullRoutes += 1;
      if (res.events.some((e) => e.type === "entered_line")) stats.entered += 1;
      const clips = res.commands
        .filter((cmd) => cmd.type === "say")
        .flatMap((cmd) => cmd.clips);
      if (clips.includes("no_staff_offer") || clips.includes("no_staff_type_offer")) {
        stats.noStaff += 1;
      }
      resultKeys(res);
      commitResult(res, nowMs);
      return;
    }
    if (ev.kind === "press") {
      const { caller } = ev;
      const call = findCall(caller.id);
      if (!call || call.state === "ended" || call.typed_mode) return;
      const res = onCallerKey(state, {
        callId: caller.id,
        digit: caller.pressDigit,
        now: nowMs,
      });
      stats.presses += 1;
      resultKeys(res);
      if (res.changed) {
        commitResult(res, nowMs);
        const cb = state.callbacks?.[state.callbacks.length - 1];
        if (cb && res.events.some((e) => e.type === "callback_created")) {
          stats.callbacksSaved += 1;
          if (cb.source === "caller_typed") stats.typedCallbacks += 1;
        }
      }
      const after = findCall(caller.id);
      if (after && after.typed_mode === "entry") {
        caller.digitIndex = 0;
        stats.typingStarts += 1;
        schedule(nowMs + 1000, "typed", { caller });
      }
      return;
    }
    if (ev.kind === "typed") {
      const { caller } = ev;
      const call = findCall(caller.id);
      if (!call || call.state === "ended" || !call.typed_mode) return;
      if (call.say_active) {
        schedule(nowMs + 1000, "typed", { caller });
        return;
      }
      if (call.typed_mode === "entry") {
        if (caller.digitIndex < caller.digits.length) {
          const digit = caller.digits[caller.digitIndex];
          caller.digitIndex += 1;
          const res = onCallerKey(state, {
            callId: caller.id,
            digit,
            now: nowMs,
          });
          if (res.changed) commitResult(res, nowMs);
          schedule(nowMs + 1000, "typed", { caller });
        } else {
          const res = onCallerKey(state, {
            callId: caller.id,
            digit: "#",
            now: nowMs,
          });
          caller.digitIndex = 0;
          stats.typedHashes += 1;
          if (res.changed) commitResult(res, nowMs);
          schedule(nowMs + 1000, "typed", { caller });
        }
        return;
      }
      if (call.typed_mode === "confirm") {
        if (caller.confirmChoice === "wait") {
          schedule(nowMs + 11000, "typed", { caller });
          return;
        }
        const key = caller.confirmChoice;
        const res = onCallerKey(state, {
          callId: caller.id,
          digit: key,
          now: nowMs,
        });
        stats.confirmKeys += 1;
        resultKeys(res);
        if (res.changed) {
          commitResult(res, nowMs);
          const cb = state.callbacks?.[state.callbacks.length - 1];
          if (cb && res.events.some((e) => e.type === "callback_created")) {
            stats.callbacksSaved += 1;
            if (cb.source === "caller_typed") stats.typedCallbacks += 1;
          }
        }
        if (key === "2") {
          caller.digitIndex = 0;
          schedule(nowMs + 1000, "typed", { caller });
        }
      }
      return;
    }
    if (ev.kind === "hangup") {
      const { caller } = ev;
      const call = findCall(caller.id);
      if (!call || call.state === "ended") return;
      const next = structuredClone(state);
      const target = next.calls.find((item) => item.id === caller.id);
      const connected =
        Boolean(target.connected_at) ||
        ["bridged", "held", "agent_answered"].includes(target.state);
      if (connected && !target.disposition) target.disposition = "Resolved";
      const agentId = connected && target.agent_id ? target.agent_id : null;
      state = next;
      const res = onCallEnded(state, {
        callId: caller.id,
        agentId,
        now: nowMs,
      });
      if (res.changed) {
        stats.callerHangups += 1;
        commitResult(res, nowMs);
      }
      return;
    }
    if (ev.kind === "sayDone") {
      const call = findCall(ev.callId);
      if (!call || call.state === "ended" || !call.say_active) return;
      if ((sayVersion.get(ev.callId) ?? 0) !== ev.version) return;
      const res = onSayDone(state, {
        callId: ev.callId,
        reason: "ended",
        now: nowMs,
      });
      if (!res.changed) return;
      state = res.state;
      stats.sayDones += 1;
      const hangups = (res.commands ?? []).filter((cmd) => cmd.type === "hangup");
      applyCommands(res, nowMs);
      for (const _ of hangups) {
        const current = findCall(ev.callId);
        if (!current || current.state === "ended") continue;
        const ended = onCallEnded(state, {
          callId: ev.callId,
          agentId: current.agent_id ?? null,
          now: nowMs,
        });
        if (ended.changed) {
          state = ended.state;
          stats.sayHangups += 1;
        }
      }
      return;
    }
    if (ev.kind === "staffChange") {
      const next = structuredClone(state);
      const agent = next.agents[randInt(0, next.agents.length - 1)];
      const action = ["away", "available", "browserOff", "browserOn"][randInt(0, 3)];
      const online = (item) =>
        item.active !== false &&
        item.signed_in !== false &&
        item.status !== "Offline" &&
        item.status !== "Away" &&
        item.browser_present !== false;
      if (action === "away" && agent.status === "Available") {
        const remaining = next.agents.filter((item) => item.id !== agent.id && online(item)).length;
        if (remaining >= 2) {
          agent.status = "Away";
          agent.updated_at = iso(nowMs);
          state = next;
          stats.staffChanges += 1;
        }
      } else if (action === "available" && agent.status === "Away") {
        agent.status = "Available";
        agent.ready_since = iso(nowMs);
        agent.updated_at = iso(nowMs);
        state = next;
        stats.staffChanges += 1;
      } else if (action === "browserOff" && agent.browser_present !== false) {
        const remaining = next.agents.filter((item) => item.id !== agent.id && online(item)).length;
        if (remaining >= 2) {
          agent.browser_present = false;
          agent.updated_at = iso(nowMs);
          state = next;
          stats.staffChanges += 1;
        }
      } else if (action === "browserOn" && agent.browser_present === false) {
        agent.browser_present = true;
        if (agent.status === "Available") agent.ready_since = iso(nowMs);
        agent.updated_at = iso(nowMs);
        state = next;
        stats.staffChanges += 1;
      }
      return;
    }
    if (ev.kind === "lineHours") {
      const next = structuredClone(state);
      const line = next.lines.find((item) => item.id === ev.lineId);
      line.business_hours = ev.closed ? CLOSED : OPEN_HOURS;
      state = next;
      stats.lineChanges += 1;
      return;
    }
    if (ev.kind === "answerCall") {
      const call = findCall(ev.callId);
      if (!call || call.state === "ended" || call.offered_agent_id !== ev.agentId) return;
      const until = call.offer_expires_at ? Date.parse(call.offer_expires_at) : null;
      if (until != null && until <= nowMs) return;
      const answered = onCallAnswered(state, { callId: ev.callId, now: nowMs });
      if (answered.changed) state = answered.state;
      const next = structuredClone(state);
      const target = next.calls.find((item) => item.id === ev.callId);
      target.state = "bridged";
      target.agent_id = ev.agentId;
      target.connected_at = iso(nowMs);
      target.offered_agent_id = null;
      target.offer_expires_at = null;
      target.answer_deadline = null;
      const agent = next.agents.find((item) => item.id === ev.agentId);
      if (agent) {
        agent.status = "Busy";
        agent.updated_at = iso(nowMs);
      }
      state = next;
      stats.answered += 1;
      schedule(nowMs + randInt(10, 45) * 1000, "finishCall", {
        callId: ev.callId,
        agentId: ev.agentId,
      });
      return;
    }
    if (ev.kind === "expireCallOffer") {
      const call = findCall(ev.callId);
      if (
        !call ||
        call.state === "ended" ||
        call.offered_agent_id !== ev.agentId
      ) {
        return;
      }
      const until = call.offer_expires_at ? Date.parse(call.offer_expires_at) : null;
      if (until != null && until > nowMs) return;
      const next = structuredClone(state);
      const target = next.calls.find((item) => item.id === ev.callId);
      target.offered_agent_id = null;
      target.offer_expires_at = null;
      target.avoid_agent_ids = [
        ...new Set([...(target.avoid_agent_ids ?? []), ev.agentId]),
      ];
      target.avoid_until = iso(nowMs + SKIP_AFTER_DECLINE_MS);
      state = next;
      stats.callOfferExpired += 1;
      return;
    }
    if (ev.kind === "finishCall") {
      const call = findCall(ev.callId);
      if (!call || call.state === "ended" || call.agent_id !== ev.agentId) return;
      const next = structuredClone(state);
      const target = next.calls.find((item) => item.id === ev.callId);
      if (!target.disposition) target.disposition = "Resolved";
      state = next;
      const res = onCallEnded(state, {
        callId: ev.callId,
        agentId: ev.agentId,
        now: nowMs,
      });
      if (res.changed) {
        stats.finished += 1;
        commitResult(res, nowMs);
      }
      return;
    }
    if (ev.kind === "claimCbOffer") {
      const cb = findCallback(ev.callbackId);
      if (!cb || cb.status !== "pending" || cb.offered_agent_id !== ev.agentId) return;
      const until = cb.offer_expires_at ? Date.parse(cb.offer_expires_at) : null;
      if (until != null && until <= nowMs) return;
      const res = claimCallback(state, {
        callbackId: ev.callbackId,
        agentId: ev.agentId,
        now: nowMs,
      });
      if (!res.ok) return;
      stats.claims += 1;
      state = res.state;
      schedule(nowMs + randInt(2, 6) * 1000, "cbAttempt", {
        callbackId: ev.callbackId,
        agentId: ev.agentId,
      });
      return;
    }
    if (ev.kind === "declineCbOffer") {
      const cb = findCallback(ev.callbackId);
      if (!cb || cb.status !== "pending" || cb.offered_agent_id !== ev.agentId) return;
      const until = cb.offer_expires_at ? Date.parse(cb.offer_expires_at) : null;
      if (until != null && until <= nowMs) return;
      const res = declineCallbackOffer(state, {
        callbackId: ev.callbackId,
        agentId: ev.agentId,
        now: nowMs,
        reason: "decline",
      });
      if (res.changed) {
        stats.declines += 1;
        state = res.state;
      }
      return;
    }
    if (ev.kind === "cbAttempt") {
      const cb = findCallback(ev.callbackId);
      if (!cb || cb.status !== "calling" || cb.agent_id !== ev.agentId) return;
      if (chance(0.3)) {
        const dispositions = ["Resolved", "Follow-up booked"];
        const res = onAnsweredOutcome(state, {
          callbackId: ev.callbackId,
          disposition: dispositions[randInt(0, 1)],
          now: nowMs,
        });
        if (res.changed) {
          stats.answeredCb += 1;
          state = res.state;
        }
      } else {
        const outcomes = [
          "no_answer",
          "busy",
          "refused",
          "dial_failed",
          "caller_hung_up",
          "limit_refused",
          "left_message",
        ];
        const result = outcomes[randInt(0, outcomes.length - 1)];
        const res = onAttempt(state, {
          callbackId: ev.callbackId,
          result,
          now: nowMs,
        });
        if (res.changed) {
          stats.attempts += 1;
          state = res.state;
        }
      }
      return;
    }
    throw new Error(`Unknown test event ${ev.kind}`);
  };

  const last10 = (value) => String(value ?? "").replace(/\D/g, "").slice(-10);
  const liveCallOffer = (call, nowMs) => {
    if (!call.offered_agent_id) return false;
    if (call.state === "ended" || call.state === "transferred") return false;
    const until = call.offer_expires_at ? Date.parse(call.offer_expires_at) : null;
    return until == null || until > nowMs;
  };
  const liveCallbackOffer = (callback, nowMs) => {
    if (!callback.offered_agent_id) return false;
    const until = callback.offer_expires_at
      ? Date.parse(callback.offer_expires_at)
      : null;
    return until == null || until > nowMs;
  };

  const assertInvariants = (nowMs, label) => {
    const ctx = `${iso(nowMs)} ${label}`;
    for (const id of createdCallIds) {
      assert.ok(
        state.calls.some((call) => call.id === id),
        `call ${id} lost at ${ctx}`,
      );
    }
    const offerAgents = new Map();
    for (const call of state.calls) {
      if (!liveCallOffer(call, nowMs)) continue;
      assert.equal(
        offerAgents.has(call.offered_agent_id),
        false,
        `agent ${call.offered_agent_id} holds two live offers at ${ctx}`,
      );
      offerAgents.set(call.offered_agent_id, `call:${call.id}`);
    }
    for (const callback of state.callbacks ?? []) {
      if (!liveCallbackOffer(callback, nowMs)) continue;
      assert.equal(
        offerAgents.has(callback.offered_agent_id),
        false,
        `agent ${callback.offered_agent_id} holds call and callback offers at ${ctx}`,
      );
      offerAgents.set(callback.offered_agent_id, `callback:${callback.id}`);
    }

    const offers = chooseOffers(state, nowMs);
    assert.equal(
      new Set(offers.map((offer) => offer.id)).size,
      offers.length,
      `duplicate offered entry at ${ctx}`,
    );
    assert.equal(
      new Set(offers.map((offer) => offer.agentId)).size,
      offers.length,
      `duplicate offered agent at ${ctx}`,
    );
    const liveCalls = state.calls.filter((call) => call.state !== "ended");
    for (const offer of offers) {
      if (offer.kind !== "callback") continue;
      const callback = (state.callbacks ?? []).find(
        (item) => item.id === offer.id,
      );
      assert.ok(callback && callback.status === "pending", `offered callback missing at ${ctx}`);
      const key = last10(callback.phone);
      const phoneOnCall = liveCalls.some(
        (call) =>
          last10(call.caller_number) === key ||
          last10(call.destination_number) === key,
      );
      assert.equal(phoneOnCall, false, `offered callback phone on a live call at ${ctx}`);
      if (callback.source_call_id) {
        const source = state.calls.find(
          (call) => call.id === callback.source_call_id,
        );
        assert.ok(
          !source || source.state === "ended",
          `offered callback source call is live at ${ctx}`,
        );
      }
    }

    const ranked = rankEntries(state, nowMs);
    const rankedIds = new Set(ranked.map((entry) => entry.id));
    for (let i = 0; i + 1 < ranked.length; i += 1) {
      const a = ranked[i];
      const b = ranked[i + 1];
      if (a.overdue !== b.overdue) {
        assert.equal(a.overdue, true, `overdue entries must lead at ${ctx}`);
        continue;
      }
      if (a.overdue) {
        assert.ok(a.clock <= b.clock, `overdue clock order at ${ctx}`);
        if (a.clock === b.clock) {
          assert.ok(a.askedAt <= b.askedAt, `overdue askedAt order at ${ctx}`);
        }
      } else {
        assert.ok(a.priority >= b.priority, `priority order at ${ctx}`);
        if (a.priority === b.priority) {
          assert.ok(a.clock <= b.clock, `clock order at ${ctx}`);
          if (a.clock === b.clock) {
            assert.ok(a.askedAt <= b.askedAt, `askedAt order at ${ctx}`);
          }
        }
      }
    }
    const lastClockByLinePriority = new Map();
    for (const entry of ranked) {
      if (entry.kind !== "call") continue;
      const key = `${entry.lineId}|${entry.priority}`;
      if (lastClockByLinePriority.has(key)) {
        const previous = lastClockByLinePriority.get(key);
        assert.ok(
          previous <= entry.clock,
          `later arrival overtook same line and priority at ${ctx}`,
        );
      }
      lastClockByLinePriority.set(key, entry.clock);
    }

    const activeCallbacks = (state.callbacks ?? []).filter((callback) =>
      ["pending", "calling"].includes(callback.status),
    );
    const callbackKeys = new Set();
    const sourceKeys = new Set();
    for (const callback of activeCallbacks) {
      const key = `${last10(callback.phone)}|${callback.queue_id ?? callback.line_id}`;
      assert.equal(
        callbackKeys.has(key),
        false,
        `duplicate active callback for ${key} at ${ctx}`,
      );
      callbackKeys.add(key);
      if (callback.source_call_id) {
        assert.equal(
          sourceKeys.has(callback.source_call_id),
          false,
          `duplicate active callback for source ${callback.source_call_id} at ${ctx}`,
        );
        sourceKeys.add(callback.source_call_id);
      }
    }

    for (const call of state.calls) {
      if (call.state !== "queued" || !call.queue_id) continue;
      assert.ok(
        state.lines.some((line) => line.id === call.queue_id),
        `waiting call on unknown line at ${ctx}`,
      );
      if (!call.offered_agent_id) {
        assert.ok(
          rankedIds.has(call.id),
          `waiting caller ${call.id} lost from rank at ${ctx}`,
        );
      }
    }
  };

  const doTick = (nowMs) => {
    const pre = state;
    const eligible = new Set();
    for (const call of pre.calls ?? []) {
      if (call.state !== "queued" || !call.queue_id) continue;
      if (call.offered_agent_id || call.agent_id) continue;
      if (call.typed_mode || call.say_active || call.recording_notice_pending) continue;
      if (call.last_offer_clip_at == null) {
        const entered = Date.parse(
          call.wait_entered_at ?? call.waiting_since ?? call.created_at,
        );
        if (Number.isFinite(entered) && nowMs >= entered + FIRST_CLIP_DELAY_MS) {
          eligible.add(call.id);
        }
      } else {
        const lastOffer = Date.parse(call.last_offer_clip_at);
        if (
          Number.isFinite(lastOffer) &&
          nowMs - lastOffer >= OFFER_EVERY_MS
        ) {
          eligible.add(call.id);
        }
      }
    }
    const res = tick(pre, nowMs);
    const sayIds = new Set(
      (res.commands ?? [])
        .filter((cmd) => cmd.type === "say")
        .map((cmd) => cmd.callId),
    );
    for (const id of eligible) {
      assert.ok(
        sayIds.has(id),
        `eligible waiting caller ${id} missed due clip at ${iso(nowMs)}`,
      );
    }
    for (const call of pre.calls ?? []) {
      if (call.state === "ended") continue;
      if (!sayIds.has(call.id)) continue;
      if (call.typed_mode) continue;
      assert.equal(
        Boolean(
          call.offered_agent_id || call.say_active || call.recording_notice_pending,
        ),
        false,
        `tick clipped a blocked caller ${call.id} at ${iso(nowMs)}`,
      );
    }
    for (const call of pre.calls ?? []) {
      if (call.state === "ended") continue;
      const after = res.state.calls.find((item) => item.id === call.id);
      assert.notEqual(after.state, "ended", `tick ended caller ${call.id}`);
    }
    for (const ev of res.events ?? []) {
      if (ev.type === "overflowed") stats.overflows += 1;
    }
    if (res.changed) {
      commitResult(res, nowMs);
      stats.ticksChanged += 1;
    } else {
      state = res.state;
      stats.ticksUnchanged += 1;
    }
    for (const offer of res.offers ?? []) {
      if (offer.kind === "call") {
        const call = findCall(offer.id);
        if (!call || call.state === "ended" || call.offered_agent_id) continue;
        const next = structuredClone(state);
        const target = next.calls.find((item) => item.id === offer.id);
        target.offered_agent_id = offer.agentId;
        target.offer_expires_at = iso(nowMs + CALLBACK_ANSWER_MS);
        state = next;
        stats.callOffers += 1;
        if (chance(0.7)) {
          schedule(nowMs + randInt(1, 4) * 1000, "answerCall", {
            callId: offer.id,
            agentId: offer.agentId,
          });
        } else {
          schedule(nowMs + CALLBACK_ANSWER_MS, "expireCallOffer", {
            callId: offer.id,
            agentId: offer.agentId,
          });
        }
      } else {
        const resOffer = offerCallback(state, offer.id, offer.agentId, nowMs);
        if (!resOffer.changed) continue;
        state = resOffer.state;
        stats.callbackOffers += 1;
        const roll = rng();
        if (roll < 0.5) {
          schedule(nowMs + randInt(1, 4) * 1000, "claimCbOffer", {
            callbackId: offer.id,
            agentId: offer.agentId,
          });
        } else if (roll < 0.72) {
          schedule(nowMs + randInt(1, 4) * 1000, "declineCbOffer", {
            callbackId: offer.id,
            agentId: offer.agentId,
          });
        }
      }
    }
  };

  for (let sec = 0; sec < DAY_SECONDS; sec += 1) {
    const nowMs = DAY_START + sec * 1000;
    for (;;) {
      const due = takeDue(nowMs);
      if (due.length === 0) break;
      for (const ev of due) {
        onEvent(ev, nowMs);
        assertInvariants(nowMs, `after ${ev.kind}`);
      }
    }
    doTick(nowMs);
    assertInvariants(nowMs, "after tick");
  }

  assert.equal(stats.routed, 200);
  assert.equal(routedIds.size, 200);
  assert.ok(stats.entered > 20, "expected live line entries");
  assert.ok(stats.closedRoutes > 5, "expected closed route clips");
  assert.ok(stats.fullRoutes > 0, "expected full route clips");
  assert.ok(stats.noStaff > 0, "expected no-staff entry clips");
  assert.ok(stats.overflows > 0, "expected at least one overflow");
  assert.ok(stats.callbacksSaved > 5, "expected saved callbacks");
  assert.ok(stats.callbackOffers > 3, "expected callback offers");
  assert.ok(stats.claims > 3, "expected callback claims");
  assert.ok(stats.attempts > 3, "expected callback attempts");
  assert.ok(stats.typingStarts > 2, "expected hidden typing starts");
  assert.ok(stats.typedCallbacks > 0, "expected a typed-number callback");
  assert.ok(stats.callOfferExpired > 0, "expected an expired call offer");
  assert.ok(stats.staffChanges > 0, "expected staff status changes");
  assert.ok(stats.lineChanges === 4, "expected line hours changes");
});
