import test from "node:test";
import assert from "node:assert/strict";
import { encodeClientState, decodeClientState } from "../lib/client-state.mjs";
import { createCallEngine } from "../lib/call-engine.mjs";
import {
  IVR_MENU_TIMEOUT_MS,
  IVR_STUCK_GRACE_MS,
  ivrPromptWindowMs,
} from "../lib/ivr.mjs";
import { menuSsml } from "../lib/menus.mjs";
import { lineRule } from "../lib/lines.mjs";
import {
  handleVoiceWebhook,
  getEngine,
  ensureRuntime,
  resetRuntimeForTests,
  restartRuntimeForTests,
  saveTelnyxSettings,
  processQueueTick,
  readCenterRecords,
  seedCenterRecords,
  getCallWithLegs,
  updateRoutingConfig,
} from "./helpers/center-harness.mjs";
import { sql } from "../lib/db.mjs";

process.env.CC_LOCAL_DB_PATH = ":memory:";

const FIRST_LINE =
  "Thank you for calling Contact Center. Press 1 to speak with someone.";
const SECOND_LINE =
  "Press 2 for billing, 3 for tier 2 triage, or 4 to request a callback. Or stay on the line.";
const MENU_SSML = `<speak>${FIRST_LINE}<break time="4s"/>${SECOND_LINE}</speak>`;
const INVALID_REPEAT_SSML = `<speak>That was not a valid choice. ${SECOND_LINE}</speak>`;

const MESSAGE_TEXT = "We are at 12 Sample Street. Goodbye.";

const PUBLISHED_FIRST =
  "Thank you for calling Northstar Home Health. Press 1 for intake.";
const PUBLISHED_REST =
  "Press 2 for referrals, 7 for nurse triage, 0 to request a callback, or 9 for our address. Or stay on the line.";
const PUBLISHED_SSML = `<speak>${PUBLISHED_FIRST}<break time="4s"/>${PUBLISHED_REST}</speak>`;
const PUBLISHED_REPEAT_SSML = `<speak>That was not a valid choice. ${PUBLISHED_REST}</speak>`;
const PUBLISHED_MENU = {
  greeting: "Thank you for calling Northstar Home Health.",
  keys: [
    {
      digit: "1",
      words: "for intake",
      when: "first",
      ending: { kind: "line", lineId: "q_intake" },
    },
    {
      digit: "2",
      words: "for referrals",
      when: "later",
      ending: { kind: "line", lineId: "q_referral" },
    },
    {
      digit: "7",
      words: "for nurse triage",
      when: "later",
      ending: { kind: "line", lineId: "q_triage" },
    },
    {
      digit: "0",
      words: "to request a callback",
      when: "later",
      ending: { kind: "callback", lineId: "q_referral" },
    },
    {
      digit: "9",
      words: "for our address",
      when: "later",
      ending: { kind: "message", text: MESSAGE_TEXT },
    },
  ],
  silence: { lineId: "q_referral" },
};

const V3_FIRST = "Thanks for calling the new line. Press 1 for intake.";
const V3_REST = "Press 8 for referrals, or 6 for our address. Or stay on the line.";
const V3_SSML = `<speak>${V3_FIRST}<break time="4s"/>${V3_REST}</speak>`;
const MENU_V3 = {
  greeting: "Thanks for calling the new line.",
  keys: [
    {
      digit: "1",
      words: "for intake",
      when: "first",
      ending: { kind: "line", lineId: "q_intake" },
    },
    {
      digit: "8",
      words: "for referrals",
      when: "later",
      ending: { kind: "line", lineId: "q_referral" },
    },
    {
      digit: "6",
      words: "for our address",
      when: "later",
      ending: {
        kind: "message",
        text: "We are open from nine to five. Goodbye.",
      },
    },
  ],
  silence: { lineId: "q_intake" },
};

const BROKEN_MENU = {
  greeting: "Thank you for calling the broken menu line.",
  keys: [
    {
      digit: "1",
      words: "for intake",
      when: "first",
      ending: { kind: "line", lineId: "q_intake" },
    },
    {
      digit: "7",
      words: "for nurse triage",
      when: "later",
      ending: { kind: "line", lineId: "q_gone" },
    },
  ],
  silence: { lineId: "q_intake" },
};

async function withStubTelnyx(fn, { refuseGatherStop = false, autoRing = false } = {}) {
  const previous = {
    key: process.env.TELNYX_API_KEY,
    connectionId: process.env.TELNYX_CONNECTION_ID,
    fromNumber: process.env.TELNYX_FROM_NUMBER,
    publicUrl: process.env.APP_PUBLIC_URL,
  };
  const originalFetch = globalThis.fetch;
  const requests = [];
  process.env.TELNYX_API_KEY = "test-key";
  process.env.TELNYX_CONNECTION_ID = "";
  process.env.TELNYX_FROM_NUMBER = "";
  process.env.APP_PUBLIC_URL = "https://app.example.test";
  globalThis.fetch = async (url, options = {}) => {
    const target = new URL(String(url));
    const method = (options.method || "GET").toUpperCase();
    const body = options.body ? JSON.parse(options.body) : null;
    requests.push({ method, path: target.pathname, body });
    if (
      refuseGatherStop &&
      method === "POST" &&
      target.pathname.endsWith("/actions/gather_stop")
    ) {
      return new Response(
        JSON.stringify({
          errors: [
            { code: "90015", title: "Unprocessable Entity", detail: "gather is not active" },
          ],
        }),
        { status: 422, headers: { "content-type": "application/json" } },
      );
    }
    return new Response(JSON.stringify({ data: { result: "ok" } }), { status: 200 });
  };
  try {
    await sql("delete from telnyx_settings").catch(() => {});
    await resetRuntimeForTests();
    await ensureRuntime();
    await saveTelnyxSettings({
      connectionId: "conn-cc-menu",
      fromNumber: "+12028675300",
      autoRing,
    });
    await fn(requests);
  } finally {
    globalThis.fetch = originalFetch;
    for (const [name, value] of [
      ["TELNYX_API_KEY", previous.key],
      ["TELNYX_CONNECTION_ID", previous.connectionId],
      ["TELNYX_FROM_NUMBER", previous.fromNumber],
      ["APP_PUBLIC_URL", previous.publicUrl],
    ]) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    await sql("delete from telnyx_settings").catch(() => {});
    await resetRuntimeForTests();
  }
}

function requestPath(cc, action) {
  return `/v2/calls/${cc}/actions/${action}`;
}

function requestsFor(requests, cc, action = null) {
  const wanted = action
    ? requestPath(cc, action)
    : `/v2/calls/${cc}/actions/`;
  return requests.filter(
    (item) =>
      item.method === "POST" &&
      (action ? item.path === wanted : item.path.startsWith(wanted)),
  );
}

function gatherRequests(requests, cc = null) {
  return (cc ? requestsFor(requests, cc, "gather_using_speak") : requests.filter(
    (item) =>
      item.method === "POST" && item.path.endsWith("/actions/gather_using_speak"),
  )).map((item) => ({
    path: item.path,
    payload: item.body?.payload,
    payload_type: item.body?.payload_type,
    voice: item.body?.voice,
    language: item.body?.language,
    timeout_millis: item.body?.timeout_millis,
    valid_digits: item.body?.valid_digits,
    maximum_tries: item.body?.maximum_tries,
    client_state: decodeClientState(item.body?.client_state),
  }));
}

function speakRequests(requests, cc) {
  return requestsFor(requests, cc, "speak").map((item) => ({
    path: item.path,
    payload: item.body?.payload,
    client_state: decodeClientState(item.body?.client_state),
    command_id: item.body?.command_id,
  }));
}

function hangupRequests(requests, cc) {
  return requestsFor(requests, cc, "hangup");
}

function gatherStopRequests(requests, cc) {
  return requestsFor(requests, cc, "gather_stop");
}

async function answeredWebhook(callControlId, to = "+12028675300", from = "+14155550182") {
  return handleVoiceWebhook({
    data: {
      id: `evt-menu-answered-${callControlId}-${Date.now()}-${Math.random()}`,
      event_type: "call.answered",
      payload: {
        call_control_id: callControlId,
        direction: "incoming",
        from,
        to,
      },
    },
  });
}

async function startInboundWebhook(callControlId, to = "+12028675300", from = "+14155550182") {
  const initiated = await handleVoiceWebhook({
    data: {
      id: `evt-menu-init-${callControlId}-${Date.now()}-${Math.random()}`,
      event_type: "call.initiated",
      payload: {
        call_control_id: callControlId,
        direction: "incoming",
        from,
        to,
      },
    },
  });
  // The menu gather waits for Telnyx call.answered; answer-first is the base flow.
  const answered = await answeredWebhook(callControlId, to, from);
  return { ...initiated, ...answered, sessionId: initiated.sessionId ?? answered.sessionId };
}

async function callRecord(callId) {
  return (await getCallWithLegs(callId))?.call ?? null;
}

async function gatherEnded(
  callControlId,
  sessionId,
  attempt,
  { digits = "", status = "timeout" } = {},
) {
  return handleVoiceWebhook({
    data: {
      id: `evt-menu-gather-${callControlId}-${attempt}-${Date.now()}-${Math.random()}`,
      event_type: "call.gather.ended",
      payload: {
        call_control_id: callControlId,
        digits,
        status,
        client_state: encodeClientState({ role: "ivr", sessionId, attempt }),
      },
    },
  });
}

async function dtmf(callControlId, digit, clientState = null) {
  return handleVoiceWebhook({
    data: {
      id: `evt-menu-dtmf-${callControlId}-${digit}-${Date.now()}-${Math.random()}`,
      event_type: "call.dtmf.received",
      payload: {
        call_control_id: callControlId,
        digit,
        ...(clientState ? { client_state: encodeClientState(clientState) } : {}),
      },
    },
  });
}

async function hangup(callControlId, hangupCause = "normal_clearing") {
  return handleVoiceWebhook({
    data: {
      id: `evt-menu-hangup-${callControlId}-${Date.now()}-${Math.random()}`,
      event_type: "call.hangup",
      payload: {
        call_control_id: callControlId,
        hangup_cause: hangupCause,
      },
    },
  });
}

async function speakEnded(callControlId, sessionId, speechId) {
  return handleVoiceWebhook({
    data: {
      id: `evt-menu-speak-${callControlId}-${Date.now()}-${Math.random()}`,
      event_type: "call.speak.ended",
      payload: {
        call_control_id: callControlId,
        client_state: encodeClientState({ role: "speak", sessionId, speechId }),
      },
    },
  });
}

function menuRecord(content, version = 2) {
  return {
    number: "+12028675300",
    rev: 1,
    live: { version, content, by: "Test Admin", at: "2026-12-24T12:00:00.000Z" },
    draft: null,
  };
}

async function seedMenu(content, version = 2) {
  return seedCenterRecords({
    "menu:+12028675300": menuRecord(content, version),
  });
}

async function renameQueue(queueId, name) {
  const records = await readCenterRecords();
  const queue = records[`queue:${queueId}`];
  assert.ok(queue, `queue ${queueId} exists`);
  await seedCenterRecords({ [`queue:${queueId}`]: { ...queue, name } });
}

function menuDigits(call) {
  return (call?.menu?.keys ?? []).map((key) => String(key?.digit ?? "")).join("");
}

test("no published menu: arrival uses today's menu byte for byte, digits 1234, no version", async () => {
  await withStubTelnyx(async (requests) => {
    await sql("delete from webhook_events");
    const started = await startInboundWebhook("cc-nomenu-arrive");
    const callId = started.sessionId;
    const gathers = gatherRequests(requests, "cc-nomenu-arrive");
    assert.equal(gathers.length, 1);
    assert.equal(gathers[0].payload, MENU_SSML);
    assert.equal(gathers[0].payload_type, "ssml");
    assert.equal(gathers[0].voice, "female");
    assert.equal(gathers[0].language, "en-US");
    assert.equal(gathers[0].timeout_millis, IVR_MENU_TIMEOUT_MS);
    assert.equal(gathers[0].valid_digits, "1234");
    assert.equal(gathers[0].maximum_tries, 1);
    assert.equal(gathers[0].client_state.attempt, 0);
    assert.equal(gathers[0].client_state.role, "ivr");
    const callRequests = requestsFor(requests, "cc-nomenu-arrive");
    assert.deepEqual(
      callRequests.map((item) => item.path),
      [requestPath("cc-nomenu-arrive", "answer"), requestPath("cc-nomenu-arrive", "gather_using_speak")],
    );

    const call = await callRecord(callId);
    assert.equal(call.state, "ivr");
    assert.equal(call.ivr_stage, "menu");
    assert.equal(call.ivr_prompt, MENU_SSML);
    assert.equal(call.ivr_valid_digits, "1234");
    assert.equal(call.menu_version, null);
    assert.equal(menuDigits(call), "1234");
    assert.equal(call.menu.silence.lineId, "q_intake");
    const deadline = Date.parse(call.ivr_stuck_at);
    const expected = ivrPromptWindowMs(MENU_SSML, IVR_MENU_TIMEOUT_MS);
    assert.ok(deadline > Date.now() + expected - 2000);
    assert.ok(deadline <= Date.now() + expected + 2000);
  });
});

test("published menu: arrival speaks its own words, digits and stores menu/version on the call", async () => {
  await withStubTelnyx(async (requests) => {
    await sql("delete from webhook_events");
    await seedMenu(PUBLISHED_MENU, 2);
    const started = await startInboundWebhook("cc-pub-arrive");
    const callId = started.sessionId;
    const gathers = gatherRequests(requests, "cc-pub-arrive");
    assert.equal(gathers.length, 1);
    assert.equal(gathers[0].payload, PUBLISHED_SSML);
    assert.equal(gathers[0].payload_type, "ssml");
    assert.equal(gathers[0].timeout_millis, IVR_MENU_TIMEOUT_MS);
    assert.equal(gathers[0].valid_digits, "12709");
    assert.equal(gathers[0].maximum_tries, 1);
    assert.equal(gathers[0].client_state.attempt, 0);
    assert.equal(gathers[0].payload.includes("Contact Center"), false);
    assert.equal(gathers[0].payload.includes("to speak with someone"), false);

    const call = await callRecord(callId);
    assert.deepEqual(call.menu, PUBLISHED_MENU);
    assert.equal(call.menu_version, 2);
    assert.equal(call.ivr_prompt, PUBLISHED_SSML);
    assert.equal(call.ivr_valid_digits, "12709");
    assert.equal(menuDigits(call), "12709");
    const deadline = Date.parse(call.ivr_stuck_at);
    const expected = ivrPromptWindowMs(PUBLISHED_SSML, IVR_MENU_TIMEOUT_MS);
    assert.ok(deadline > Date.now() + expected - 2000);
    assert.ok(deadline <= Date.now() + expected + 2000);
  });
});

test("published menu keys route their lines and silence uses the menu's own silence line", async () => {
  await withStubTelnyx(async (requests) => {
    await sql("delete from webhook_events");
    await seedMenu(PUBLISHED_MENU, 2);
    const expected = { "1": "q_intake", "2": "q_referral", "7": "q_triage" };
    for (const [digit, queueId] of Object.entries(expected)) {
      const cc = `cc-pub-key-${digit}`;
      const started = await startInboundWebhook(cc);
      const routed = await dtmf(cc, digit, {
        role: "ivr",
        sessionId: started.sessionId,
        attempt: 0,
      });
      assert.equal(routed.routedBy, digit);
      assert.equal(routed.queueId, queueId);
      const call = await callRecord(started.sessionId);
      assert.notEqual(call.state, "ivr");
      assert.equal(call.queue_id, queueId);
      assert.equal(call.ivr_choice, digit);
      assert.equal(call.menu, undefined);
      assert.equal(call.menu_version, 2);
    }

    // Silence (Telnyx sends status invalid with empty digits) goes to the
    // menu's silence line q_referral, not the route's default_queue q_intake.
    const ccSilent = "cc-pub-silent";
    const silentStart = await startInboundWebhook(ccSilent);
    const silent = await gatherEnded(ccSilent, silentStart.sessionId, 0, {
      status: "invalid",
      digits: "",
    });
    assert.equal(silent.retry, false);
    assert.equal(silent.routedBy, "timeout");
    assert.equal(silent.queueId, "q_referral");
    assert.equal(gatherRequests(requests, ccSilent).length, 1);
    const silentCall = await callRecord(silentStart.sessionId);
    assert.notEqual(silentCall.state, "ivr");
    assert.equal(silentCall.queue_id, "q_referral");
    assert.equal(silentCall.ivr_choice, "timeout");
    assert.equal(silentCall.menu, undefined);
    assert.equal(silentCall.menu_version, 2);
    const speaks = speakRequests(requests, ccSilent);
    assert.equal(
      speaks.some((item) => String(item.payload || "").includes("not a valid choice")),
      false,
      "a silent caller never hears the invalid-choice line",
    );
  });
});

test("published menu: callback ending on digit 0 uses its own line, not the route default", async () => {
  await withStubTelnyx(async () => {
    await sql("delete from webhook_events");
    await seedMenu(PUBLISHED_MENU, 2);
    const cc = "cc-pub-callback";
    const started = await startInboundWebhook(cc);
    const routed = await dtmf(cc, "0", {
      role: "ivr",
      sessionId: started.sessionId,
      attempt: 0,
    });
    assert.equal(routed.routedBy, "0");
    assert.equal(routed.retry, false);
    const call = await callRecord(started.sessionId);
    assert.notEqual(call.state, "ivr");
    assert.equal(call.disposition, "Callback requested");
    assert.ok(call.callback_id, "call points at the created callback");
    assert.equal(call.queue_id, null);
    assert.equal(call.menu, undefined);
    assert.equal(call.menu_version, 2);
    const callbacks = getEngine().snapshot().callbacks;
    assert.equal(callbacks.length, 1);
    const callback = callbacks[0];
    assert.equal(callback.id, call.callback_id);
    assert.equal(callback.queue_id, "q_referral");
    assert.equal(callback.skill, "referral");
    assert.equal(callback.status, "pending");
    assert.equal(callback.source_call_id, started.sessionId);
    assert.notEqual(callback.queue_id, "q_intake");
  });
});

test("published menu: wrong key repeats once with its own words/digits, second wrong goes to silence line, late valid key stops newer gather", async () => {
  await withStubTelnyx(async (requests) => {
    await sql("delete from webhook_events");
    await seedMenu(PUBLISHED_MENU, 2);

    const cc = "cc-pub-wrong";
    const started = await startInboundWebhook(cc);
    const callId = started.sessionId;
    const wrongFirst = await dtmf(cc, "5", {
      role: "ivr",
      sessionId: callId,
      attempt: 0,
    });
    assert.equal(wrongFirst.retry, true);
    let gathers = gatherRequests(requests, cc);
    assert.equal(gathers.length, 2);
    assert.equal(gathers[1].payload, PUBLISHED_REPEAT_SSML);
    assert.equal(gathers[1].payload_type, "ssml");
    assert.equal(gathers[1].timeout_millis, IVR_MENU_TIMEOUT_MS);
    assert.equal(gathers[1].valid_digits, "12709");
    assert.equal(gathers[1].maximum_tries, 1);
    assert.equal(gathers[1].client_state.attempt, 1);
    let call = await callRecord(callId);
    assert.equal(call.state, "ivr");
    assert.equal(call.ivr_stage, "reoffer");
    assert.equal(call.ivr_attempt, 1);
    assert.equal(call.ivr_attempts, 1);
    assert.deepEqual(call.menu, PUBLISHED_MENU);
    assert.equal(call.menu_version, 2);

    const wrongSecond = await dtmf(cc, "8", {
      role: "ivr",
      sessionId: callId,
      attempt: 1,
    });
    assert.equal(wrongSecond.retry, false);
    call = await callRecord(callId);
    assert.notEqual(call.state, "ivr");
    assert.equal(call.queue_id, "q_referral");
    assert.equal(call.ivr_choice, "8");
    assert.equal(call.menu, undefined);
    assert.equal(call.menu_version, 2);
    gathers = gatherRequests(requests, cc);
    assert.equal(gathers.length, 2, "the invalid line is never repeated twice");

    // Late valid key from the old attempt stops the newer gather once.
    const ccLate = "cc-pub-late-valid";
    const lateStart = await startInboundWebhook(ccLate);
    const lateId = lateStart.sessionId;
    const lateWrong = await dtmf(ccLate, "5", {
      role: "ivr",
      sessionId: lateId,
      attempt: 0,
    });
    assert.equal(lateWrong.retry, true);
    assert.equal(gatherRequests(requests, ccLate).length, 2);
    const lateValid = await dtmf(ccLate, "7", {
      role: "ivr",
      sessionId: lateId,
      attempt: 0,
    });
    assert.equal(lateValid.routedBy, "7");
    assert.equal(lateValid.queueId, "q_triage");
    assert.equal(gatherRequests(requests, ccLate).length, 2, "no third gather");
    const stops = gatherStopRequests(requests, ccLate);
    assert.equal(stops.length, 1);
    assert.ok(stops[0].body?.command_id, "gather_stop sends a command_id");
    const stopIndex = requests.indexOf(stops[0]);
    const secondGatherIndex = requests.findLastIndex(
      (item) =>
        item.method === "POST" &&
        item.path === requestPath(ccLate, "gather_using_speak"),
    );
    assert.ok(secondGatherIndex >= 0 && stopIndex > secondGatherIndex);
    call = await callRecord(lateId);
    assert.notEqual(call.state, "ivr");
    assert.equal(call.queue_id, "q_triage");
    assert.equal(call.ivr_choice, "7");
    assert.equal(call.menu, undefined);
    assert.equal(call.menu_version, 2);

    // Stale timeout from the old attempt does nothing; the current attempt's
    // timeout goes to the menu's silence line without another gather.
    const ccStale = "cc-pub-stale";
    const staleStart = await startInboundWebhook(ccStale);
    const staleId = staleStart.sessionId;
    await dtmf(ccStale, "5", { role: "ivr", sessionId: staleId, attempt: 0 });
    const before = await callRecord(staleId);
    assert.equal(before.ivr_attempt, 1);
    const lateTimeout = await gatherEnded(ccStale, staleId, 0, {
      status: "invalid",
      digits: "",
    });
    assert.equal(lateTimeout.ignored, true);
    assert.equal(lateTimeout.routedBy, null);
    assert.equal(lateTimeout.retry, false);
    const afterLate = await callRecord(staleId);
    assert.equal(afterLate.state, "ivr");
    assert.equal(afterLate.ivr_stage, "reoffer");
    assert.equal(afterLate.ivr_attempt, 1);
    assert.equal(afterLate.ivr_attempts, 1);
    assert.equal(afterLate.ivr_stuck_at, before.ivr_stuck_at);
    assert.equal(gatherRequests(requests, ccStale).length, 2, "no extra gather is sent");

    const currentTimeout = await gatherEnded(ccStale, staleId, 1, {
      status: "invalid",
      digits: "",
    });
    assert.equal(currentTimeout.routedBy, "timeout");
    assert.equal(currentTimeout.queueId, "q_referral");
    assert.equal(gatherRequests(requests, ccStale).length, 2);
    const timedOutCall = await callRecord(staleId);
    assert.notEqual(timedOutCall.state, "ivr");
    assert.equal(timedOutCall.queue_id, "q_referral");
    assert.equal(timedOutCall.menu, undefined);
    assert.equal(timedOutCall.menu_version, 2);
  });
});

test("a call keeps the menu it started with when the published menu is replaced and a queue is renamed", async () => {
  await withStubTelnyx(async (requests) => {
    await sql("delete from webhook_events");
    await seedMenu(PUBLISHED_MENU, 2);
    const ccOld = "cc-keep-old";
    const oldStart = await startInboundWebhook(ccOld);
    const oldId = oldStart.sessionId;
    const oldWrong = await dtmf(ccOld, "5", {
      role: "ivr",
      sessionId: oldId,
      attempt: 0,
    });
    assert.equal(oldWrong.retry, true);
    let oldGathers = gatherRequests(requests, ccOld);
    assert.equal(oldGathers.length, 2);
    assert.equal(oldGathers[1].payload, PUBLISHED_REPEAT_SSML);
    assert.equal(oldGathers[1].valid_digits, "12709");

    // Replace the published menu and rename the referral queue after the call began.
    await seedMenu(MENU_V3, 3);
    await renameQueue("q_referral", "Care Navigation");

    // The old call's repeat keeps its saved v2 words and digits.
    const oldCall = await callRecord(oldId);
    assert.deepEqual(oldCall.menu, PUBLISHED_MENU);
    assert.equal(oldCall.menu_version, 2);
    assert.equal(oldCall.ivr_attempt, 1);

    // Key 7 exists only on the old menu and still reaches q_triage.
    const oldRouted = await dtmf(ccOld, "7", {
      role: "ivr",
      sessionId: oldId,
      attempt: 1,
    });
    assert.equal(oldRouted.routedBy, "7");
    assert.equal(oldRouted.queueId, "q_triage");
    oldGathers = gatherRequests(requests, ccOld);
    assert.equal(oldGathers.length, 2);
    assert.equal(oldGathers[1].valid_digits, "12709");
    const oldAfter = await callRecord(oldId);
    assert.notEqual(oldAfter.state, "ivr");
    assert.equal(oldAfter.queue_id, "q_triage");
    assert.equal(oldAfter.menu, undefined);
    assert.equal(oldAfter.menu_version, 2);

    // The next caller gets the new menu's words, digits and version.
    const ccNew = "cc-keep-new";
    const newStart = await startInboundWebhook(ccNew);
    const newGathers = gatherRequests(requests, ccNew);
    assert.equal(newGathers.length, 1);
    assert.equal(newGathers[0].payload, V3_SSML);
    assert.equal(newGathers[0].valid_digits, "186");
    const newCall = await callRecord(newStart.sessionId);
    assert.deepEqual(newCall.menu, MENU_V3);
    assert.equal(newCall.menu_version, 3);
    const newRouted = await dtmf(ccNew, "8", {
      role: "ivr",
      sessionId: newStart.sessionId,
      attempt: 0,
    });
    assert.equal(newRouted.routedBy, "8");
    assert.equal(newRouted.queueId, "q_referral");
    const newAfter = await callRecord(newStart.sessionId);
    assert.equal(newAfter.queue_id, "q_referral");
    assert.equal(newAfter.menu, undefined);
    assert.equal(newAfter.menu_version, 3);
  });
});

test("a call in the first message keeps its menu when the published menu is replaced and a queue is renamed", async () => {
  await withStubTelnyx(async (requests) => {
    await sql("delete from webhook_events");
    await seedMenu(PUBLISHED_MENU, 2);
    const ccOld = "cc-first-msg-old";
    const oldStart = await startInboundWebhook(ccOld);
    const oldId = oldStart.sessionId;
    assert.equal((await callRecord(oldId)).ivr_stage, "menu");

    // Replace the published menu and rename the queue while the caller is
    // still in the first message.
    await seedMenu(MENU_V3, 3);
    await renameQueue("q_referral", "Care Navigation");

    const oldCall = await callRecord(oldId);
    assert.deepEqual(oldCall.menu, PUBLISHED_MENU);
    assert.equal(oldCall.menu_version, 2);

    // Key 0 is a callback only on the old menu; it still creates a callback
    // on the old ending's own line q_referral.
    const oldRouted = await dtmf(ccOld, "0", {
      role: "ivr",
      sessionId: oldId,
      attempt: 0,
    });
    assert.equal(oldRouted.routedBy, "0");
    const oldAfter = await callRecord(oldId);
    assert.notEqual(oldAfter.state, "ivr");
    assert.equal(oldAfter.disposition, "Callback requested");
    assert.ok(oldAfter.callback_id);
    assert.equal(oldAfter.menu, undefined);
    assert.equal(oldAfter.menu_version, 2);
    const callback = getEngine()
      .snapshot()
      .callbacks.find((item) => item.id === oldAfter.callback_id);
    assert.equal(callback.queue_id, "q_referral");
    assert.equal(gatherRequests(requests, ccOld).length, 1);

    // The next caller gets the new menu's words, digits and version.
    const ccNew = "cc-first-msg-new";
    const newStart = await startInboundWebhook(ccNew);
    const newGathers = gatherRequests(requests, ccNew);
    assert.equal(newGathers.length, 1);
    assert.equal(newGathers[0].payload, V3_SSML);
    assert.equal(newGathers[0].valid_digits, "186");
    const newCall = await callRecord(newStart.sessionId);
    assert.deepEqual(newCall.menu, MENU_V3);
    assert.equal(newCall.menu_version, 3);
  });
});

test("a call without a published menu keeps its starting words when a queue is renamed", async () => {
  await withStubTelnyx(async (requests) => {
    await sql("delete from webhook_events");
    const ccOld = "cc-start-old";
    const oldStart = await startInboundWebhook(ccOld);
    const oldId = oldStart.sessionId;
    let oldGathers = gatherRequests(requests, ccOld);
    assert.equal(oldGathers.length, 1);
    assert.equal(oldGathers[0].payload, MENU_SSML);
    const oldCall = await callRecord(oldId);
    assert.equal(oldCall.menu_version, null);
    assert.equal(oldCall.menu.keys.find((key) => key.digit === "2").words, "for billing");

    await renameQueue("q_referral", "Care Navigation");

    const oldWrong = await dtmf(ccOld, "9", {
      role: "ivr",
      sessionId: oldId,
      attempt: 0,
    });
    assert.equal(oldWrong.retry, true);
    oldGathers = gatherRequests(requests, ccOld);
    assert.equal(oldGathers.length, 2);
    assert.equal(oldGathers[1].payload, INVALID_REPEAT_SSML);
    assert.ok(oldGathers[1].payload.includes("for billing"));
    assert.equal(oldGathers[1].payload.includes("Care Navigation"), false);

    const ccNew = "cc-start-new";
    const newStart = await startInboundWebhook(ccNew);
    const newGathers = gatherRequests(requests, ccNew);
    assert.equal(newGathers.length, 1);
    assert.ok(newGathers[0].payload.includes("Press 2 for care navigation"));
    assert.equal(newGathers[0].payload.includes("for billing"), false);
    assert.equal(newGathers[0].valid_digits, "1234");
    const newCall = await callRecord(newStart.sessionId);
    assert.equal(newCall.menu_version, null);
    assert.equal(
      newCall.menu.keys.find((key) => key.digit === "2").words,
      "for care navigation",
    );

    const oldRouted = await dtmf(ccOld, "2", {
      role: "ivr",
      sessionId: oldId,
      attempt: 1,
    });
    assert.equal(oldRouted.routedBy, "2");
    assert.equal(oldRouted.queueId, "q_referral");
    const oldAfter = await callRecord(oldId);
    assert.equal(oldAfter.queue_id, "q_referral");
    assert.equal(oldAfter.menu, undefined);
    assert.equal(oldAfter.menu_version, null);
  });
});

test("published menu that no longer passes checks falls back to today's starting menu", async () => {
  await withStubTelnyx(async (requests) => {
    await sql("delete from webhook_events");
    await seedMenu(BROKEN_MENU, 5);
    const cc = "cc-fallback";
    const started = await startInboundWebhook(cc);
    const callId = started.sessionId;
    const gathers = gatherRequests(requests, cc);
    assert.equal(gathers.length, 1);
    assert.equal(gathers[0].payload, MENU_SSML);
    assert.equal(gathers[0].valid_digits, "1234");
    assert.equal(gathers[0].payload_type, "ssml");
    const call = await callRecord(callId);
    assert.equal(call.menu_version, null);
    assert.equal(menuDigits(call), "1234");
    assert.equal(call.ivr_prompt, MENU_SSML);
    assert.equal(call.ivr_valid_digits, "1234");

    const routed = await dtmf(cc, "2", {
      role: "ivr",
      sessionId: callId,
      attempt: 0,
    });
    assert.equal(routed.routedBy, "2");
    assert.equal(routed.queueId, "q_referral");
  });
});

test("direct engine callers and saved calls without a menu use today's starting menu", () => {
  const make = () => createCallEngine({ settings: { softphone: false, mode: "demo" } });

  const direct = make();
  const started = direct.startInboundIvr({
    caller_number: "+14155550183",
    call_control_id: "cc-direct-menu",
    destination_number: "+12028675300",
  });
  assert.equal(started.valid_digits, "1234");
  assert.equal(started.menu_prompt, MENU_SSML);
  assert.equal(started.call.menu_version, null);
  assert.equal(menuDigits(started.call), "1234");

  const first = make();
  const one = first.startInboundIvr({
    caller_number: "+14155550183",
    call_control_id: "cc-legacy-menu",
    destination_number: "+12028675300",
  });
  const snap = first.snapshot();
  const rawCall = snap.calls.find((item) => item.id === one.call.id);
  delete rawCall.menu;
  const reloaded = make();
  reloaded.hydrate({
    agents: snap.agents,
    queues: snap.queues,
    routes: snap.routes,
    calls: snap.calls,
    legs: snap.legs,
    callbacks: snap.callbacks,
    settings: snap.settings,
  });
  const saved = reloaded.callById(one.call.id);
  assert.equal(saved.menu, undefined);
  assert.equal(saved.menu_version, null);

  const wrong = reloaded.routeIvr(one.call.id, "9");
  assert.equal(wrong.retry, true);
  assert.equal(wrong.commands[0].payload, INVALID_REPEAT_SSML);
  assert.equal(wrong.commands[0].valid_digits, "1234");
  assert.equal(wrong.commands[0].attempt, 1);
  assert.equal(wrong.commands[0].timeout_millis, IVR_MENU_TIMEOUT_MS);

  const pressed = reloaded.routeIvr(one.call.id, "2", { attempt: 1 });
  assert.equal(pressed.routed_by, "2");
  assert.equal(pressed.queue.id, "q_referral");
  const routedCall = reloaded.callById(one.call.id);
  assert.equal(routedCall.queue_id, "q_referral");
  assert.equal(routedCall.menu_version, null);
});

test("Center restart keeps the call's saved menu, version, wrong-key repeat and key routing", async () => {
  await withStubTelnyx(async (requests) => {
    await sql("delete from webhook_events");
    await seedMenu(PUBLISHED_MENU, 2);
    const cc = "cc-restart-menu";
    const started = await startInboundWebhook(cc);
    const callId = started.sessionId;
    const wrong = await dtmf(cc, "5", {
      role: "ivr",
      sessionId: callId,
      attempt: 0,
    });
    assert.equal(wrong.retry, true);
    assert.equal(gatherRequests(requests, cc).length, 2);

    await restartRuntimeForTests();

    const afterRestart = await callRecord(callId);
    assert.equal(afterRestart.state, "ivr");
    assert.equal(afterRestart.ivr_stage, "reoffer");
    assert.equal(afterRestart.ivr_attempt, 1);
    assert.deepEqual(afterRestart.menu, PUBLISHED_MENU);
    assert.equal(afterRestart.menu_version, 2);

    const routed = await dtmf(cc, "7", {
      role: "ivr",
      sessionId: callId,
      attempt: 1,
    });
    assert.equal(routed.routedBy, "7");
    assert.equal(routed.queueId, "q_triage");
    assert.equal(gatherRequests(requests, cc).length, 2, "no third gather");
    const ended = await callRecord(callId);
    assert.notEqual(ended.state, "ivr");
    assert.equal(ended.queue_id, "q_triage");
    assert.equal(ended.menu, undefined);
    assert.equal(ended.menu_version, 2);
  });
});

test("published menu message ending speaks once, is never offered, ignores keys, and hangs up clips_done on speak end", async () => {
  await withStubTelnyx(
    async (requests) => {
      await sql("delete from webhook_events");
      await seedMenu(PUBLISHED_MENU, 2);
      const cc = "cc-pub-message";
      const started = await startInboundWebhook(cc);
      const callId = started.sessionId;
      const agentsBefore = getEngine().snapshot().agents;
      const routed = await dtmf(cc, "9", {
        role: "ivr",
        sessionId: callId,
        attempt: 0,
      });
      assert.equal(routed.routedBy, "9");
      assert.equal(routed.retry, false);

      const speaks = speakRequests(requests, cc);
      assert.equal(speaks.length, 1);
      assert.equal(speaks[0].payload, MESSAGE_TEXT);
      const call = await callRecord(callId);
      assert.equal(call.state, "ivr");
      assert.equal(call.ivr_stage, "message");
      assert.equal(call.close_after_clips, true);
      assert.equal(call.disposition, "Heard a message");
      assert.equal(call.ivr_choice, "9");
      assert.equal(call.queue_id, null);
      assert.equal(call.offered_agent_id, null);
      assert.equal(call.agent_id, null);
      assert.deepEqual(call.menu, PUBLISHED_MENU);
      assert.equal(call.menu_version, 2);
      assert.ok(call.caller_speech?.id, "speech id saved on the call");
      assert.equal(call.caller_speech.state, "active");
      assert.deepEqual(speaks[0].client_state, {
        role: "speak",
        sessionId: callId,
        speechId: call.caller_speech.id,
      });
      const speechId = call.caller_speech.id;

      const expectedWindow = ivrPromptWindowMs(MESSAGE_TEXT, 0);
      assert.ok(expectedWindow >= IVR_STUCK_GRACE_MS);
      const deadline = Date.parse(call.ivr_stuck_at);
      assert.ok(deadline > Date.now() + expectedWindow - 2000);
      assert.ok(deadline <= Date.now() + expectedWindow + 2000);

      assert.deepEqual(getEngine().snapshot().agents, agentsBefore);
      assert.equal(getEngine().snapshot().callbacks.length, 0);
      const legs = (await getCallWithLegs(callId))?.legs ?? [];
      assert.equal(legs.some((leg) => leg.leg_role === "agent"), false, "no agent leg");
      assert.deepEqual(
        requestsFor(requests, cc).map((item) => item.path),
        [
          requestPath(cc, "answer"),
          requestPath(cc, "gather_using_speak"),
          requestPath(cc, "speak"),
        ],
        "answer, one gather, one speak - no dial or gather_stop",
      );

      // Keys and gather events during the message do nothing.
      const keyOne = await dtmf(cc, "1", {
        role: "ivr",
        sessionId: callId,
        attempt: 0,
      });
      assert.equal(keyOne.ok, true);
      let during = await callRecord(callId);
      assert.deepEqual(during, call);
      const keySeven = await dtmf(cc, "7", {
        role: "ivr",
        sessionId: callId,
        attempt: 0,
      });
      assert.equal(keySeven.ok, true);
      const lateGather = await gatherEnded(cc, callId, 0, {
        digits: "2",
        status: "valid",
      });
      assert.equal(lateGather.ignored, true);
      during = await callRecord(callId);
      assert.deepEqual(during, call);
      assert.equal(speakRequests(requests, cc).length, 1);
      assert.equal(gatherRequests(requests, cc).length, 1);
      assert.equal(requestsFor(requests, cc).length, 3);
      assert.equal(getEngine().snapshot().callbacks.length, 0);

      // The matching speak-ended webhook hangs up via onSpokenDone.
      const ended = await speakEnded(cc, callId, speechId);
      assert.equal(ended.ok, true);
      const hangups = hangupRequests(requests, cc);
      assert.equal(hangups.length, 1);
      assert.equal(hangups[0].path, requestPath(cc, "hangup"));
      const after = await callRecord(callId);
      assert.equal(after.state, "ended");
      assert.equal(after.disposition, "Heard a message");
      assert.equal(after.failure_reason, "clips_done");
      assert.equal(after.close_after_clips, false);
      assert.equal(after.menu, undefined);
      assert.equal(after.menu_version, 2);
      assert.equal(after.queue_id, null);
      assert.equal(getEngine().snapshot().callbacks.length, 0);
      assert.equal(speakRequests(requests, cc).length, 1);
      assert.equal(gatherRequests(requests, cc).length, 1);
    },
    { autoRing: true },
  );
});

test("published menu message ending without speak end is hung up at the deadline (message_done), not routed", async () => {
  await withStubTelnyx(async (requests) => {
    await sql("delete from webhook_events");
    await seedMenu(PUBLISHED_MENU, 2);
    const cc = "cc-pub-message-expire";
    const started = await startInboundWebhook(cc);
    const callId = started.sessionId;
    await dtmf(cc, "9", { role: "ivr", sessionId: callId, attempt: 0 });
    const before = await callRecord(callId);
    assert.equal(before.state, "ivr");
    assert.equal(before.ivr_stage, "message");
    const deadline = Date.parse(before.ivr_stuck_at);
    assert.ok(Number.isFinite(deadline));

    const tick = await processQueueTick(deadline + 1, {
      waitForPersist: false,
      retryCleanup: false,
    });
    assert.ok((tick.ivrStuck ?? []).includes(callId));
    const hangups = hangupRequests(requests, cc);
    assert.equal(hangups.length, 1);
    assert.equal(hangups[0].path, requestPath(cc, "hangup"));
    const after = await callRecord(callId);
    assert.equal(after.state, "ended");
    assert.equal(after.disposition, "Heard a message");
    assert.equal(after.failure_reason, "message_done");
    assert.equal(after.menu, undefined);
    assert.equal(after.menu_version, 2);
    assert.equal(after.queue_id, null);
    assert.equal(getEngine().snapshot().callbacks.length, 0);
    assert.equal(speakRequests(requests, cc).length, 1);
    assert.equal(gatherRequests(requests, cc).length, 1);

    const tickAgain = await processQueueTick(deadline + 2, {
      waitForPersist: false,
      retryCleanup: false,
    });
    assert.deepEqual(tickAgain.ivrStuck ?? [], []);
    assert.equal(hangupRequests(requests, cc).length, 1);
  });
});

test("published menu message ending: early caller hangup is normal and a late speak end does nothing", async () => {
  await withStubTelnyx(async (requests) => {
    await sql("delete from webhook_events");
    await seedMenu(PUBLISHED_MENU, 2);
    const cc = "cc-pub-message-early-hangup";
    const started = await startInboundWebhook(cc);
    const callId = started.sessionId;
    await dtmf(cc, "9", { role: "ivr", sessionId: callId, attempt: 0 });
    const during = await callRecord(callId);
    assert.equal(during.ivr_stage, "message");
    const speechId = during.caller_speech.id;
    const deadline = Date.parse(during.ivr_stuck_at);
    assert.ok(speechId);
    assert.ok(Number.isFinite(deadline));

    const hungUp = await hangup(cc);
    assert.equal(hungUp.ok, true);
    let call = await callRecord(callId);
    assert.equal(call.state, "ended");
    assert.equal(call.failure_reason, "normal_clearing");
    assert.equal(call.disposition, "Heard a message");
    assert.equal(call.menu, undefined);
    assert.equal(call.menu_version, 2);
    assert.equal(hangupRequests(requests, cc).length, 0);

    // A late speak.ended for the old message does nothing.
    const lateSpeak = await speakEnded(cc, callId, speechId);
    assert.equal(lateSpeak.ok, true);
    call = await callRecord(callId);
    assert.equal(call.state, "ended");
    assert.equal(call.failure_reason, "normal_clearing");
    assert.equal(call.disposition, "Heard a message");
    assert.equal(call.menu, undefined);
    assert.equal(hangupRequests(requests, cc).length, 0);
    assert.equal(speakRequests(requests, cc).length, 1);
    assert.equal(gatherRequests(requests, cc).length, 1);

    const tick = await processQueueTick(deadline + 1, {
      waitForPersist: false,
      retryCleanup: false,
    });
    assert.equal((tick.ivrStuck ?? []).includes(callId), false);
    assert.equal(hangupRequests(requests, cc).length, 0);
    assert.equal(getEngine().snapshot().callbacks.length, 0);
  });
});

test("published menu after-hours: closed message comes first inside the same gather and keys work", async () => {
  await withStubTelnyx(async (requests) => {
    await sql("delete from webhook_events");
    const closedHours = {
      days: [],
      open: "08:00",
      close: "18:00",
      timezone: "America/New_York",
    };
    await updateRoutingConfig({
      route: {
        phone_number: "+12028675300",
        label: "Closed line",
        greeting: null,
        menu_prompt: null,
        queue_map: { "1": "q_intake", "2": "q_referral", "3": "q_triage" },
        default_queue: "q_intake",
        business_hours: closedHours,
        enabled: true,
      },
    });
    await seedMenu(PUBLISHED_MENU, 2);
    const cc = "cc-pub-after";
    const started = await startInboundWebhook(cc);
    const callId = started.sessionId;
    const expected = menuSsml(PUBLISHED_MENU, {
      afterHoursMessage: lineRule("afterHoursDefault"),
    });
    const gathers = gatherRequests(requests, cc);
    assert.equal(gathers.length, 1);
    assert.equal(gathers[0].payload, expected);
    assert.equal(gathers[0].payload_type, "ssml");
    assert.equal(gathers[0].valid_digits, "12709");
    assert.equal(gathers[0].timeout_millis, IVR_MENU_TIMEOUT_MS);
    const call = await callRecord(callId);
    assert.equal(call.after_hours, true);
    assert.equal(call.ivr_prompt, expected);
    assert.equal(call.menu_version, 2);

    const routed = await dtmf(cc, "7", {
      role: "ivr",
      sessionId: callId,
      attempt: 0,
    });
    assert.equal(routed.routedBy, "7");
    assert.equal(routed.queueId, "q_triage");
  });
});

test("published menu arrival saves only the answer-first initiated and answered turns (delta 4) and makes only answer+gather network calls", async () => {
  await withStubTelnyx(async (requests) => {
    await sql("delete from webhook_events");
    await seedMenu(PUBLISHED_MENU, 2);
    const app = globalThis[Symbol.for("cc.center.app.resolved")];
    assert.ok(app?.center, "resolved Center app is available");
    const cc = "cc-pub-arrival-count";
    const before = app.center.version;
    const started = await startInboundWebhook(cc);
    assert.equal(started.ok, true);
    const delta = app.center.version - before;
    assert.equal(delta, 4, "arrival saves the call.initiated answer turn and the call.answered gather turn");
    const callRequests = requestsFor(requests, cc);
    assert.deepEqual(
      callRequests.map((item) => item.path),
      [requestPath(cc, "answer"), requestPath(cc, "gather_using_speak")],
    );
    assert.equal(requests.length, callRequests.length, "no other network request was made");
    const gathers = gatherRequests(requests, cc);
    assert.equal(gathers.length, 1);
    assert.equal(gathers[0].payload, PUBLISHED_SSML);
    assert.equal(gathers[0].valid_digits, "12709");
  });
});
