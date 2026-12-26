import test from "node:test";
import assert from "node:assert/strict";
import {
  LINE_EVENTS,
  callbackClaimEvent,
  callbackDeclineEvent,
  callbackReopenEvent,
  callbackCloseEvent,
  callbackCreateEvent,
  callbackCallBackEvents,
  lineLimitsEvent,
} from "../components/lines/events.mjs";
import {
  formatClock,
  formatLocalTime,
  countText,
  callbackOfferView,
  callbacksView,
  callbackNoticeForCall,
  waitingOrderView,
  linesSummaryView,
  lineLimitsView,
  linesStateFrom,
} from "../components/lines/view.mjs";
import {
  PREVIEW_NOW,
  PREVIEW_AGENT_ID,
  makePreviewState,
} from "../components/lines/fixtures.mjs";
import { when } from "../components/workspace/model.mjs";

const iso = (ms) => new Date(ms).toISOString();

// ---------------------------------------------------------------------------
// Events: one small file of UI -> live-state events

test("callback events carry the fields lines.mjs keeps and name the current callback", () => {
  assert.deepEqual(callbackClaimEvent("cb_1", "agt_maya"), {
    type: LINE_EVENTS.callbackClaim,
    callbackId: "cb_1",
    agentId: "agt_maya",
  });
  assert.deepEqual(callbackDeclineEvent("cb_1", "agt_maya"), {
    type: LINE_EVENTS.callbackDecline,
    callbackId: "cb_1",
    agentId: "agt_maya",
  });
  assert.deepEqual(callbackReopenEvent("cb_1"), {
    type: LINE_EVENTS.callbackReopen,
    callbackId: "cb_1",
  });
  assert.deepEqual(callbackCloseEvent("cb_1", "closed"), {
    type: LINE_EVENTS.callbackClose,
    callbackId: "cb_1",
    reason: "closed",
  });
  assert.equal(callbackCloseEvent("cb_1").reason, "closed");
  assert.equal(LINE_EVENTS.callbackCreate, "callbacks:create");
  assert.equal(LINE_EVENTS.lineSave, "lines:save_settings");
});

test("Call back on a pending row claims once; on a failed row sends one retry event", () => {
  const pending = { id: "cb_p", status: "pending" };
  const failed = { id: "cb_f", status: "failed" };
  assert.deepEqual(callbackCallBackEvents(pending, "agt_maya"), [
    { type: "callbacks:claim", callbackId: "cb_p", agentId: "agt_maya" },
  ]);
  assert.deepEqual(callbackCallBackEvents(failed, "agt_maya"), [
    { type: "callbacks:retry", callbackId: "cb_f", agentId: "agt_maya" },
  ]);
});

test("callback create normalizes a typed US number and trims names/defaults", () => {
  const event = callbackCreateEvent({
    phone: "415-555-0183",
    name: "  Sam Brooks ",
    reason: "",
    lineId: "q_triage",
  });
  assert.deepEqual(event, {
    type: "callbacks:create",
    phone: "+14155550183",
    name: "Sam Brooks",
    reason: "Callback requested",
    lineId: "q_triage",
  });
});

test("line limits event converts minutes and days and keeps what lines.mjs reads", () => {
  const state = makePreviewState();
  const form = lineLimitsView(state, "q_triage").values;
  const saved = lineLimitsEvent(state, "q_triage", {
    ...form,
    days: "everyday",
    open: "07:30",
    close: "19:15",
    timezone: "America/Chicago",
    afterHoursMessage: "  We are closed. Press 1 for a call back.  ",
    maxWaitMinutes: "15",
    maxWaiting: "8",
    after: "move",
    overflowQueueId: "q_intake",
  });
  assert.equal(saved.ok, true);
  assert.deepEqual(saved.event, {
    type: "lines:save_settings",
    lineId: "q_triage",
    settings: {
      business_hours: {
        days: [0, 1, 2, 3, 4, 5, 6],
        open: "07:30",
        close: "19:15",
        timezone: "America/Chicago",
      },
      after_hours_message: "We are closed. Press 1 for a call back.",
      max_wait_seconds: 900,
      max_waiting: 8,
      overflow_queue_id: "q_intake",
    },
  });
});

test("line limits event: offer mode clears overflow and blank max waiting means no limit", () => {
  const state = makePreviewState();
  const form = lineLimitsView(state, "q_triage").values;
  const saved = lineLimitsEvent(state, "q_triage", {
    ...form,
    maxWaiting: "",
    maxWaitMinutes: "10",
    after: "offer",
    overflowQueueId: "q_intake",
  });
  assert.equal(saved.ok, true);
  assert.equal(saved.event.settings.max_waiting, null);
  assert.equal(saved.event.settings.overflow_queue_id, null);
  assert.equal(saved.event.settings.max_wait_seconds, 600);
  assert.deepEqual(saved.event.settings.business_hours.days, [1, 2, 3, 4, 5]);
});

test("line limits event refuses bad times, wait values, and moving to a missing or same line", () => {
  const state = makePreviewState();
  const form = lineLimitsView(state, "q_triage").values;

  const bad = lineLimitsEvent(state, "q_triage", {
    ...form,
    open: "8am",
    close: "25:00",
    maxWaitMinutes: "0",
    maxWaiting: "-2",
    afterHoursMessage: "   ",
  });
  assert.equal(bad.ok, false);
  assert.equal(bad.event, undefined);
  for (const field of ["open", "close", "maxWaitMinutes", "maxWaiting", "afterHoursMessage"]) {
    assert.ok(bad.errors[field], `expected an error for ${field}`);
  }

  const noTarget = lineLimitsEvent(state, "q_triage", {
    ...form,
    after: "move",
    overflowQueueId: "",
  });
  assert.equal(noTarget.ok, false);
  assert.ok(noTarget.errors.overflowQueueId);

  const sameLine = lineLimitsEvent(state, "q_triage", {
    ...form,
    after: "move",
    overflowQueueId: "q_triage",
  });
  assert.equal(sameLine.ok, false);
  assert.ok(sameLine.errors.overflowQueueId);

  const missing = lineLimitsEvent(state, "q_triage", {
    ...form,
    after: "move",
    overflowQueueId: "q_missing",
  });
  assert.equal(missing.ok, false);
  assert.ok(missing.errors.overflowQueueId);

  const badZone = lineLimitsEvent(state, "q_triage", {
    ...form,
    timezone: "Not/AZone",
  });
  assert.equal(badZone.ok, false);
  assert.ok(badZone.errors.timezone);
});

// ---------------------------------------------------------------------------
// Viewer state: /api/state puts the records under snapshot

test("workspace lines state lifts snapshot records for the lists, order, lines table and offer card", () => {
  const preview = makePreviewState({ mayaStatus: "Available", offerMaya: true });
  const { lines, ...rest } = preview;
  const viewerState = {
    version: 3,
    mode: "live",
    softphone: { enabled: false },
    viewer: { role: "admin" },
    snapshot: { ...rest, queues: lines },
  };
  const state = linesStateFrom(viewerState);
  assert.equal(state.mode, "live");
  assert.equal(state.viewer.role, "admin");
  assert.equal(state.lines.length, preview.lines.length);
  assert.equal(state.queues.length, preview.lines.length);
  assert.equal(state.callbacks.length, preview.callbacks.length);
  assert.equal(state.agents.length, preview.agents.length);
  assert.equal(state.calls.length, preview.calls.length);
  assert.equal(callbacksView(state, { now: PREVIEW_NOW }).rows.length, 3);
  assert.equal(waitingOrderView(state, PREVIEW_NOW).count, 3);
  // Maya has a live offer, so intake's free staff is just Luis.
  assert.equal(linesSummaryView(state, PREVIEW_NOW).rows[0].freeStaff, 1);
  assert.equal(callbackOfferView(state, PREVIEW_AGENT_ID, PREVIEW_NOW)?.callbackId, "cb_sam");
});

// ---------------------------------------------------------------------------
// View helpers: what the screens read from the fields lines.mjs keeps

test("clock helpers: duration mm:ss, local time, asked count", () => {
  assert.equal(formatClock(730), "12:10");
  assert.equal(formatClock(245), "4:05");
  assert.equal(formatClock(0), "0:00");
  assert.equal(formatClock(-3), "0:00");
  const local = iso(Date.parse("2026-12-24T15:02:02.000Z"));
  assert.equal(formatLocalTime(local, PREVIEW_NOW), when(local, PREVIEW_NOW));
  assert.match(formatLocalTime(local, PREVIEW_NOW), /^\d{1,2}:\d{2}\s?[AP]M$/);
  assert.equal(formatLocalTime("nonsense"), "—");
  assert.equal(countText(1), "once");
  assert.equal(countText(2), "2 times");
  assert.equal(countText(3), "3 times");
});

test("callback offer card shows only a live offer to this person, with name, reason, wait and offer timer", () => {
  const state = makePreviewState({ offerMaya: true });
  const offer = callbackOfferView(state, PREVIEW_AGENT_ID, PREVIEW_NOW);
  assert.ok(offer);
  assert.equal(offer.callbackId, "cb_sam");
  assert.equal(offer.name, "Sam Brooks");
  assert.equal(offer.heading, "Sam Brooks");
  assert.equal(offer.phoneText, "+1 (415) 555-0183");
  assert.equal(offer.lineName, "Tier 2 Triage");
  assert.equal(offer.askedText, "2 times");
  const samWaiting = iso(PREVIEW_NOW - 730 * 1000);
  assert.equal(offer.waitingSinceText, when(samWaiting, PREVIEW_NOW));
  assert.equal(offer.reason, "Active patient requesting nurse triage callback");
  assert.equal(offer.elapsedSeconds, 12);
  assert.equal(offer.timeText, "0:12");
  assert.equal(offer.hint, "Not dialed yet. Press Call to ring Sam.");

  assert.equal(callbackOfferView(state, "agt_luis", PREVIEW_NOW), null);
  assert.equal(callbackOfferView(state, PREVIEW_AGENT_ID, PREVIEW_NOW + 13000), null);
  assert.equal(callbackOfferView(makePreviewState({ offerMaya: false }), PREVIEW_AGENT_ID, PREVIEW_NOW), null);

  const nameless = makePreviewState({ offerMaya: true });
  const namelessCallback = nameless.callbacks.find((cb) => cb.id === "cb_sam");
  namelessCallback.name = "Inbound caller";
  const namelessOffer = callbackOfferView(nameless, PREVIEW_AGENT_ID, PREVIEW_NOW);
  assert.equal(namelessOffer.hint, "Not dialed yet. Press Call to ring the caller.");
  assert.equal(namelessOffer.heading, "+1 (415) 555-0183");
  const namelessList = callbacksView(nameless, { now: PREVIEW_NOW });
  assert.equal(namelessList.rows[0].name, "+1 (415) 555-0183");
  assert.equal(
    namelessList.rows[0].summary,
    "Active patient requesting nurse triage callback",
  );
});

test("callbacks list keeps open rows, waiting time, typed source, failed close and closed summary", () => {
  const state = makePreviewState({ liveCall: true });
  const view = callbacksView(state, { now: PREVIEW_NOW });
  assert.deepEqual(
    view.rows.map((row) => [row.name, row.status]),
    [
      ["Sam Brooks", "pending"],
      ["Riley Nguyen", "pending"],
      ["Jordan Alvarez", "failed"],
    ],
  );
  const sam = view.rows[0];
  assert.equal(sam.summary, "+1 (415) 555-0183, Active patient requesting nurse triage callback");
  assert.equal(
    sam.meta,
    `Tier 2 Triage, asked 2 times, waited 12:10, asked ${when(iso(PREVIEW_NOW - 730 * 1000), PREVIEW_NOW)}`,
  );
  assert.equal(sam.closeLabel, "Cancel");
  assert.equal(sam.canCallBack, true);

  const riley = view.rows[1];
  assert.equal(riley.meta, "Billing, asked once, waited 3:15, number typed by caller");
  assert.equal(riley.sourceTyped, true);

  const jordan = view.rows[2];
  assert.equal(jordan.meta, "No answer after 3 tries");
  assert.equal(jordan.isFailed, true);
  assert.equal(jordan.closeLabel, "Close");
  assert.equal(jordan.canCallBack, true);

  assert.equal(view.closedCount, 3);
  assert.deepEqual(view.closed.map((row) => row.label), [
    "Riley Nguyen, completed",
    "Avery Patel, completed",
    "Casey Morgan, canceled",
  ]);
  assert.deepEqual(view.lines.map((line) => line.id), ["q_intake", "q_referral", "q_triage"]);
});

test("callbacks list hides Call back while a pending retry or schedule is not due", () => {
  const state = makePreviewState();
  const riley = state.callbacks.find((cb) => cb.id === "cb_riley");
  riley.order_since = null;
  riley.next_try_at = iso(PREVIEW_NOW + 5 * 60 * 1000);
  riley.scheduled_at = null;
  const sam = state.callbacks.find((cb) => cb.id === "cb_sam");
  sam.next_try_at = iso(PREVIEW_NOW - 1000);
  const quiet = state.callbacks.find((cb) => cb.id === "cb_jordan");
  quiet.status = "pending";
  quiet.order_since = null;
  quiet.next_try_at = null;
  quiet.scheduled_at = null;

  const view = callbacksView(state, { now: PREVIEW_NOW });
  const rileyRow = view.rows.find((row) => row.id === "cb_riley");
  assert.equal(rileyRow.notDue, true);
  assert.equal(rileyRow.canCallBack, false);
  assert.equal(rileyRow.canClose, true);
  assert.equal(rileyRow.retryAt, iso(PREVIEW_NOW + 5 * 60 * 1000));
  assert.equal(
    rileyRow.retryText,
    `Try again at ${when(iso(PREVIEW_NOW + 5 * 60 * 1000), PREVIEW_NOW)}`,
  );

  const samRow = view.rows.find((row) => row.id === "cb_sam");
  assert.equal(samRow.notDue, false);
  assert.equal(samRow.canCallBack, true);
  assert.equal(samRow.retryText, null);

  const quietRow = view.rows.find((row) => row.id === "cb_jordan");
  assert.equal(quietRow.notDue, true);
  assert.equal(quietRow.canCallBack, false);
  assert.equal(quietRow.retryText, "Not due yet");

  const failedRow = callbacksView(makePreviewState(), { now: PREVIEW_NOW })
    .rows.find((row) => row.id === "cb_jordan");
  assert.equal(failedRow.notDue, false);
  assert.equal(failedRow.canCallBack, true);
});

test("callback notice matches a live call's number or typed source call, not an ended call", () => {
  const state = makePreviewState({ liveCall: true });
  const live = state.calls.find((call) => call.id === "call_live_sam");
  const notice = callbackNoticeForCall(state, live);
  assert.ok(notice);
  assert.equal(notice.callbackId, "cb_sam");
  assert.equal(notice.text, "This number is waiting for a call back.");
  assert.equal(notice.actionLabel, "Close callback");

  const ended = { ...live, state: "ended" };
  assert.equal(callbackNoticeForCall(state, ended), null);
  assert.equal(callbackNoticeForCall(state, { ...live, caller_number: "+14155550199" }), null);

  const typedState = structuredClone(state);
  typedState.calls.push({
    id: "call_hidden",
    state: "queued",
    caller_number: null,
    queue_id: "q_referral",
  });
  typedState.callbacks.find((cb) => cb.id === "cb_riley").source_call_id = "call_hidden";
  const typedNotice = callbackNoticeForCall(
    typedState,
    typedState.calls.find((call) => call.id === "call_hidden"),
  );
  assert.equal(typedNotice.callbackId, "cb_riley");
});

test("waiting order shares one rank: overdue callback first, then oldest, names and durations clear", () => {
  const state = makePreviewState({ mayaStatus: "Busy" });
  const view = waitingOrderView(state, PREVIEW_NOW);
  assert.equal(view.count, 4);
  assert.deepEqual(
    view.rows.map((row) => [row.number, row.name, row.timeText, row.description, row.overdue]),
    [
      [1, "Sam Brooks", "12:10", "Tier 2 Triage, call back due, waited 12:10", true],
      [2, "Jordan Alvarez", "4:05", "General Support, waiting 4:05", false],
      [3, "Riley Nguyen", "2:40", "Billing, waiting 2:40", false],
      [4, "Sam Brooks", "1:15", "General Support, waiting 1:15", false],
    ],
  );
  assert.equal(view.rows[0].note, "Overdue: goes ahead of every line");
  assert.equal(view.rows[1].note, null);
});

test("lines table counts waiting rows, oldest wait, longest wait, free staff, and marks only over-capacity line", () => {
  const state = makePreviewState({ mayaStatus: "Busy" });
  const { rows } = linesSummaryView(state, PREVIEW_NOW);
  // The Oldest wait bar reads added fields; existing fields and values stay
  // exactly as before.
  assert.deepEqual(rows, [
    {
      id: "q_intake",
      name: "General Support",
      waiting: 2,
      oldestText: "4:05",
      oldestSeconds: 245,
      oldestSince: iso(PREVIEW_NOW - 245000),
      maxWaitSeconds: 600,
      longestWaitText: "10 min",
      freeStaff: 1,
      hot: true,
    },
    {
      id: "q_referral",
      name: "Billing",
      waiting: 1,
      oldestText: "2:40",
      oldestSeconds: 160,
      oldestSince: iso(PREVIEW_NOW - 160000),
      maxWaitSeconds: 600,
      longestWaitText: "10 min",
      freeStaff: 1,
      hot: false,
    },
    {
      id: "q_triage",
      name: "Tier 2 Triage",
      waiting: 1,
      oldestText: "12:10",
      oldestSeconds: 730,
      oldestSince: iso(PREVIEW_NOW - 730000),
      maxWaitSeconds: 600,
      longestWaitText: "10 min",
      freeStaff: 0,
      hot: false,
    },
  ]);

  const empty = linesSummaryView(
    { ...state, calls: [], callbacks: [] },
    PREVIEW_NOW,
  );
  assert.equal(empty.rows[0].waiting, 0);
  assert.equal(empty.rows[0].oldestText, "—");
  assert.equal(empty.rows[0].oldestSeconds, null);
  assert.equal(empty.rows[0].oldestSince, null);
  assert.equal(empty.rows[0].hot, false);
});

test("lines free staff uses the Center offer readiness rule on snapshots without browser_present", () => {
  const strip = (fixture) => ({
    ...fixture,
    agents: fixture.agents.map(({ browser_present, ...rest }) => rest),
  });
  const live = makePreviewState({ liveCall: true });
  const state = linesStateFrom({
    softphone: { enabled: false },
    snapshot: strip(live),
  });
  assert.equal(state.agents.every((agent) => agent.browser_present === true), true);
  // Luis is on a live call: intake loses him, referral keeps Maya and Priya.
  assert.deepEqual(
    linesSummaryView(state, PREVIEW_NOW).rows.map((row) => row.freeStaff),
    [1, 2, 1],
  );
  // Maya has a live callback offer: only Luis on intake and Priya on referral.
  const offered = linesStateFrom({
    softphone: { enabled: false },
    snapshot: strip(makePreviewState({ offerMaya: true })),
  });
  assert.deepEqual(
    linesSummaryView(offered, PREVIEW_NOW).rows.map((row) => row.freeStaff),
    [1, 1, 0],
  );
});

test("line limits view reads hours, messages, wait limit and overflow target for each line", () => {
  const state = makePreviewState();
  const view = lineLimitsView(state, "q_triage");
  assert.equal(view.title, "Tier 2 Triage: hours and waiting");
  assert.deepEqual(view.values, {
    days: "weekdays",
    open: "08:00",
    close: "18:00",
    timezone: "America/New_York",
    afterHoursMessage: "Our office is closed. Press 1 to request a call back.",
    maxWaitMinutes: "10",
    maxWaiting: "20",
    after: "offer",
    overflowQueueId: "",
  });
  assert.deepEqual(view.otherLines, [
    { id: "q_intake", name: "General Support" },
    { id: "q_referral", name: "Billing" },
  ]);
  assert.ok(view.timezones.includes("America/New_York"));

  const moved = structuredClone(state);
  Object.assign(moved.lines.find((line) => line.id === "q_triage"), {
    max_waiting: null,
    overflow_queue_id: "q_intake",
    business_hours: {
      days: [0, 1, 2, 3, 4, 5, 6],
      open: "09:00",
      close: "17:00",
      timezone: "America/Chicago",
    },
  });
  const movedView = lineLimitsView(moved, "q_triage");
  assert.equal(movedView.values.days, "everyday");
  assert.equal(movedView.values.maxWaiting, "");
  assert.equal(movedView.values.after, "move");
  assert.equal(movedView.values.overflowQueueId, "q_intake");
  assert.equal(movedView.values.timezone, "America/Chicago");
  assert.equal(lineLimitsView(state, "q_missing"), null);
});
