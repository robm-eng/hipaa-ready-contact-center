import test from "node:test";
import assert from "node:assert/strict";
import { encodeClientState, decodeClientState } from "../lib/client-state.mjs";
import { createCallEngine } from "../lib/call-engine.mjs";
import {
  IVR_MENU_BREAK_MS,
  IVR_MENU_TIMEOUT_MS,
  IVR_STUCK_GRACE_MS,
  ivrMenuFor,
  ivrMenuSsml,
  ivrPromptWindowMs,
} from "../lib/ivr.mjs";
import {
  handleVoiceWebhook,
  getEngine,
  ensureRuntime,
  resetRuntimeForTests,
  saveTelnyxSettings,
  processQueueTick,
  getCallWithLegs,
  updateRoutingConfig,
} from "./helpers/center-harness.mjs";
import { sql } from "../lib/db.mjs";

const FIRST_LINE =
  "Thank you for calling Contact Center. Press 1 to speak with someone.";
const SECOND_LINE =
  "Press 2 for billing, 3 for tier 2 triage, or 4 to request a callback. Or stay on the line.";
const MENU_SSML = `<speak>${FIRST_LINE}<break time="4s"/>${SECOND_LINE}</speak>`;
const INVALID_REPEAT_SSML = `<speak>That was not a valid choice. ${SECOND_LINE}</speak>`;

async function withStubTelnyx(fn, { refuseGatherStop = false } = {}) {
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
    if (refuseGatherStop && method === "POST" && target.pathname.endsWith("/actions/gather_stop")) {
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
      autoRing: false,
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

function gatherRequests(requests) {
  return requests
    .filter(
      (item) =>
        item.method === "POST" && item.path.endsWith("/actions/gather_using_speak"),
    )
    .map((item) => ({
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
  const answered = await handleVoiceWebhook({
    data: {
      id: `evt-menu-answered-${callControlId}-${Date.now()}-${Math.random()}`,
      event_type: "call.answered",
      payload: { call_control_id: callControlId },
    },
  });
  return { ...answered, sessionId: answered.sessionId ?? initiated.sessionId };
}

async function callRecord(callId) {
  return (await getCallWithLegs(callId))?.call ?? null;
}

async function gatherEnded(callControlId, sessionId, attempt, { digits = "", status = "timeout" } = {}) {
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

async function hangup(callControlId) {
  return handleVoiceWebhook({
    data: {
      id: `evt-menu-hangup-${callControlId}-${Date.now()}-${Math.random()}`,
      event_type: "call.hangup",
      payload: { call_control_id: callControlId, hangup_cause: "normal_clearing" },
    },
  });
}

test("menu wording is built in one place as one escaped SSML message", () => {
  const menu = ivrMenuFor({});
  assert.equal(menu.first, FIRST_LINE);
  assert.equal(menu.second, SECOND_LINE);
  assert.equal(menu.choices, SECOND_LINE);
  assert.equal(ivrMenuSsml(menu.first, menu.second), MENU_SSML);
  assert.equal(IVR_MENU_TIMEOUT_MS, 8000);
  assert.equal(IVR_MENU_BREAK_MS, 4000);
  // 32 words at 2.5 words/s + 4 s break + 8 s gather + 15 s grace.
  assert.equal(Math.ceil(((12 + 20) / 2.5) * 1000), 12800);
  assert.equal(
    ivrPromptWindowMs(ivrMenuSsml(menu.first, menu.second), IVR_MENU_TIMEOUT_MS),
    12800 + 4000 + 8000 + 15000,
  );

  const named = ivrMenuFor({ organizationName: "Northstar Home Health" });
  assert.equal(named.first, "Thank you for calling Northstar Home Health. Press 1 to speak with someone.");
  assert.equal(named.second, SECOND_LINE);

  const customGreeting = ivrMenuFor({ greeting: "Thank you for calling the QA line.", organizationName: "Northstar" });
  assert.equal(customGreeting.first, "Thank you for calling the QA line. Press 1 to speak with someone.");

  // A saved prompt on a number still wins as the whole menu.
  const savedPrompt = ivrMenuFor({
    organizationName: "Northstar",
    menuPrompt: "Welcome to Northstar. Press 1 for help.",
  });
  assert.equal(savedPrompt.first, "Welcome to Northstar. Press 1 for help.");
  assert.equal(savedPrompt.second, "");
  assert.equal(savedPrompt.choices, "Welcome to Northstar. Press 1 for help.");
  assert.equal(ivrMenuSsml(savedPrompt.first, savedPrompt.second), "<speak>Welcome to Northstar. Press 1 for help.</speak>");

  // One queue choice gets no empty second message or break.
  const oneChoice = ivrMenuFor({ queueMap: { "1": "q_triage" }, queues: [{ id: "q_triage", name: "Home Health Tier 2 Triage" }] });
  assert.equal(oneChoice.second, "");
  assert.equal(oneChoice.choices, "Press 1 to speak with someone.");
  assert.equal(
    ivrMenuSsml(oneChoice.first, oneChoice.second),
    "<speak>Thank you for calling Contact Center. Press 1 to speak with someone.</speak>",
  );
  const partial = ivrMenuFor({ queueMap: { "1": "q_intake", "2": "q_referral" } });
  assert.equal(partial.second, "Press 2 for billing, or 4 to request a callback. Or stay on the line.");

  // Saved text is escaped in SSML.
  const escaped = ivrMenuFor({
    greeting: `Call "A&B" <now> it's`,
    queueMap: { "1": "q_intake", "2": "q_referral" },
    queues: [{ id: "q_referral", name: "R&D <team>" }],
  });
  const escapedSsml = ivrMenuSsml(escaped.first, escaped.second);
  assert.ok(escapedSsml.startsWith(`<speak>Call &quot;A&amp;B&quot; &lt;now&gt; it&apos;s `));
  assert.ok(escapedSsml.includes("Press 2 for r&amp;d &lt;team&gt;, or 4 to request a callback."));
  assert.equal((escapedSsml.match(/</g) || []).length, 3, "only speak and break tags are raw");
});

test("live one-menu gather sends SSML with a 4 s break and 8 s wait, then silence goes straight to default", async () => {
  await withStubTelnyx(async (requests) => {
    await sql("delete from webhook_events");
    const started = await startInboundWebhook("cc-menu-one");
    assert.equal(started.ok, true);
    const gathers = gatherRequests(requests);
    assert.equal(gathers.length, 1);
    assert.equal(gathers[0].payload, MENU_SSML);
    assert.equal(gathers[0].payload_type, "ssml");
    assert.equal(gathers[0].voice, "female");
    assert.equal(gathers[0].language, "en-US");
    assert.equal(gathers[0].timeout_millis, 8000);
    assert.equal(gathers[0].valid_digits, "1234");
    assert.equal(gathers[0].maximum_tries, 1);
    assert.equal(gathers[0].client_state.attempt, 0);
    assert.equal(gathers[0].client_state.role, "ivr");

    const callId = started.sessionId;
    const engine = getEngine();
    const call = engine.callById(callId);
    assert.equal(call.ivr_prompt, MENU_SSML);
    const initialDeadline = Date.parse(call.ivr_stuck_at);
    const expectedWindow = 12800 + 4000 + 8000 + IVR_STUCK_GRACE_MS;
    assert.ok(initialDeadline > Date.now() + expectedWindow - 2000);
    assert.ok(initialDeadline <= Date.now() + expectedWindow + 2000);

    // Telnyx reports a silent caller as status "invalid" with empty digits.
    const silent = await gatherEnded("cc-menu-one", callId, 0, { status: "invalid", digits: "" });
    assert.equal(silent.routedBy, "timeout");
    assert.equal(silent.queueId, "q_intake");
    assert.equal(gatherRequests(requests).length, 1, "no second gather is sent");
    const queued = engine.callById(callId);
    assert.equal(queued.state, "queued");
    assert.equal(queued.ivr_choice, "timeout");
    assert.equal(queued.ivr_stage, "routed");
    const speaks = requests.filter(
      (item) => item.method === "POST" && item.path.endsWith("/actions/speak"),
    );
    assert.equal(
      speaks.some((item) => String(item.body?.payload || "").includes("not a valid choice")),
      false,
      "a silent caller never hears the invalid-choice line",
    );
  });
});

test("keys 1 to 4 work during the single menu message", async () => {
  await withStubTelnyx(async () => {
    await sql("delete from webhook_events");
    const expected = { "1": "q_intake", "2": "q_referral", "3": "q_triage" };
    for (const digit of ["1", "2", "3"]) {
      const cc = `cc-menu-key-${digit}`;
      const started = await startInboundWebhook(cc);
      const routed = await dtmf(cc, digit, { role: "ivr", sessionId: started.sessionId, attempt: 0 });
      assert.equal(routed.routedBy, digit);
      assert.equal(routed.queueId, expected[digit]);
      assert.equal(getEngine().callById(started.sessionId).state, "queued");
    }
    {
      const cc = "cc-menu-key-4";
      const started = await startInboundWebhook(cc);
      const routed = await dtmf(cc, "4", { role: "ivr", sessionId: started.sessionId, attempt: 0 });
      assert.equal(routed.routedBy, "4");
      const call = getEngine().callById(started.sessionId);
      assert.notEqual(call.state, "ivr");
      assert.equal(call.callback_id != null, true);
      assert.equal(getEngine().snapshot().callbacks.length, 1);
    }
  });
});

test("no press routes straight to the default line with ivr_choice timeout", async () => {
  await withStubTelnyx(async (requests) => {
    await sql("delete from webhook_events");
    const started = await startInboundWebhook("cc-menu-silent");
    const callId = started.sessionId;
    const done = await gatherEnded("cc-menu-silent", callId, 0, { status: "timeout", digits: "" });
    assert.equal(done.routedBy, "timeout");
    assert.equal(done.queueId, "q_intake");
    const call = getEngine().callById(callId);
    assert.equal(call.state, "queued");
    assert.equal(call.ivr_choice, "timeout");
    assert.equal(gatherRequests(requests).length, 1);
    // Watchdog ticks after the call is already queued do not route it twice.
    const ticksAfter = await processQueueTick(Date.parse(call.ivr_stuck_at) + 1, {
      waitForPersist: false,
      retryCleanup: false,
    });
    assert.deepEqual(ticksAfter.ivrStuck ?? [], []);
    assert.equal(getEngine().callById(callId).state, "queued");
  });
});

test("a wrong key repeats the choices without the greeting once, then falls back to the default line", async () => {
  await withStubTelnyx(async (requests) => {
    await sql("delete from webhook_events");
    const cc = "cc-menu-wrong";
    const started = await startInboundWebhook(cc);
    const callId = started.sessionId;
    const wrongFirst = await dtmf(cc, "9", { role: "ivr", sessionId: callId, attempt: 0 });
    assert.equal(wrongFirst.retry, true);
    let gathers = gatherRequests(requests);
    assert.equal(gathers.length, 2);
    assert.equal(gathers[1].payload, INVALID_REPEAT_SSML);
    assert.equal(gathers[1].payload_type, "ssml");
    assert.equal(gathers[1].timeout_millis, 8000);
    assert.equal(gathers[1].maximum_tries, 1);
    assert.equal(gathers[1].client_state.attempt, 1);
    let call = getEngine().callById(callId);
    assert.equal(call.state, "ivr");
    assert.equal(call.ivr_stage, "reoffer");
    assert.equal(call.ivr_attempts, 1);

    const wrongSecond = await dtmf(cc, "8", { role: "ivr", sessionId: callId, attempt: 1 });
    assert.equal(wrongSecond.queueId, "q_intake");
    assert.equal(wrongSecond.retry, false);
    call = getEngine().callById(callId);
    assert.equal(call.state, "queued");
    assert.equal(getEngine().snapshot().callbacks.length, 0);
    gathers = gatherRequests(requests);
    assert.equal(gathers.length, 2, "the invalid line is never repeated twice");

    // A valid key during the repeat still routes.
    await sql("delete from webhook_events");
    const cc2 = "cc-menu-wrong-then-valid";
    const two = await startInboundWebhook(cc2);
    await dtmf(cc2, "9", { role: "ivr", sessionId: two.sessionId, attempt: 0 });
    const routed = await dtmf(cc2, "2", { role: "ivr", sessionId: two.sessionId, attempt: 1 });
    assert.equal(routed.routedBy, "2");
    assert.equal(routed.queueId, "q_referral");
  });
});

test("caller hangs up during the menu and is never routed later", async () => {
  await withStubTelnyx(async () => {
    await sql("delete from webhook_events");
    const cc1 = "cc-menu-hang";
    const one = await startInboundWebhook(cc1);
    await hangup(cc1);
    assert.equal((await callRecord(one.sessionId))?.state, "ended");
    const lateGather = await gatherEnded(cc1, one.sessionId, 0);
    assert.equal(lateGather.ok, true);
    assert.equal(lateGather.routedBy, undefined);
    const deadline = Date.parse((await callRecord(one.sessionId)).ivr_stuck_at);
    const ticks = await processQueueTick(deadline + 1, { waitForPersist: false, retryCleanup: false });
    assert.deepEqual(ticks.ivrStuck ?? [], []);
    assert.equal((await callRecord(one.sessionId))?.state, "ended");
    assert.equal(getEngine().snapshot().callbacks.length, 0);
  });
});

test("app restart keeps the single prompt, a wrong-key repeat and a safe deadline", () => {
  const make = () => createCallEngine({ settings: { softphone: true, mode: "demo" } });

  const first = make();
  const one = first.startInboundIvr({ caller_number: "+14155550183", call_control_id: "cc-restart-0" });
  const snap1 = first.snapshot();
  const reloaded1 = make();
  reloaded1.hydrate({ calls: snap1.calls, legs: snap1.legs, callbacks: snap1.callbacks });
  const call1 = reloaded1.callById(one.call.id);
  assert.equal(call1.state, "ivr");
  assert.equal(call1.ivr_prompt, MENU_SSML);
  const silent = reloaded1.routeIvr(one.call.id, "", { reason: "invalid" });
  assert.equal(silent.routed_by, "timeout");
  assert.equal(silent.queue.id, "q_intake");

  const second = make();
  const two = second.startInboundIvr({ caller_number: "+14155550183", call_control_id: "cc-restart-1" });
  const wrong = second.routeIvr(two.call.id, "9");
  assert.equal(wrong.retry, true);
  assert.equal(wrong.commands[0].attempt, 1);
  assert.equal(wrong.commands[0].payload, INVALID_REPEAT_SSML);
  assert.equal(wrong.commands[0].timeout_millis, IVR_MENU_TIMEOUT_MS);
  const snap2 = second.snapshot();
  const reloaded2 = make();
  reloaded2.hydrate({ calls: snap2.calls, legs: snap2.legs, callbacks: snap2.callbacks });
  const call2 = reloaded2.callById(two.call.id);
  assert.equal(call2.ivr_attempt, 1);
  const pressed = reloaded2.routeIvr(two.call.id, "2", { attempt: 1 });
  assert.equal(pressed.routed_by, "2");
  assert.equal(pressed.queue.id, "q_referral");

  // A saved call with no prompt and an empty-digits timeout still routes default.
  const legacy = make();
  const old = legacy.startInboundIvr({ caller_number: "+14155550183", call_control_id: "cc-restart-old" });
  const snap4 = legacy.snapshot();
  const rawCall = snap4.calls.find((item) => item.id === old.call.id);
  delete rawCall.ivr_prompt;
  const reloaded4 = make();
  reloaded4.hydrate({ calls: snap4.calls, legs: snap4.legs, callbacks: snap4.callbacks });
  const legacyTimeout = reloaded4.routeIvr(old.call.id, "", { reason: "timeout" });
  assert.equal(legacyTimeout.retry, undefined);
  assert.equal(legacyTimeout.queue.id, "q_intake");
});

test("after-hours message comes first inside the same single menu gather and keys work", async () => {
  await withStubTelnyx(async (requests) => {
    await sql("delete from webhook_events");
    const closedHours = { days: [], open: "08:00", close: "18:00", timezone: "America/New_York" };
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
    const started = await startInboundWebhook("cc-after-menu");
    const gathers = gatherRequests(requests);
    assert.equal(gathers.length, 1);
    assert.equal(gathers[0].payload_type, "ssml");
    assert.equal(
      gathers[0].payload,
      `<speak>Our office is currently closed. ${FIRST_LINE}<break time="4s"/>${SECOND_LINE}</speak>`,
    );
    assert.equal((gathers[0].payload.match(/currently closed/g) || []).length, 1);
    assert.equal((gathers[0].payload.match(/request a callback/g) || []).length, 1);
    assert.equal((gathers[0].payload.match(/stay on the line/g) || []).length, 1);
    assert.equal(gathers[0].timeout_millis, 8000);
    const call = getEngine().callById(started.sessionId);
    assert.equal(call.after_hours, true);

    const silent = await gatherEnded("cc-after-menu", started.sessionId, 0, { status: "invalid", digits: "" });
    assert.equal(silent.routedBy, "timeout");
    assert.equal(silent.queueId, "q_intake");
    assert.equal(gatherRequests(requests).length, 1);

    // Key 3 during the after-hours menu still reaches triage.
    await sql("delete from webhook_events");
    const pressed = await startInboundWebhook("cc-after-press");
    const direct = await dtmf("cc-after-press", "3", { role: "ivr", sessionId: pressed.sessionId, attempt: 0 });
    assert.equal(direct.routedBy, "3");
    assert.equal(direct.queueId, "q_triage");
  });
});

test("a saved menu_prompt on a number wins, is escaped, and its timeout routes default without a second gather", async () => {
  await withStubTelnyx(async (requests) => {
    await sql("delete from webhook_events");
    await updateRoutingConfig({
      route: {
        phone_number: "+12028675300",
        label: "Custom prompt line",
        greeting: "Thank you for calling the QA line.",
        menu_prompt: "Welcome to A&B. Press 1 for help, or press 4 for a callback.",
        queue_map: { "1": "q_triage" },
        default_queue: "q_referral",
        enabled: true,
      },
    });
    const cc = "cc-menu-custom-prompt";
    const started = await startInboundWebhook(cc);
    const gathers = gatherRequests(requests);
    assert.equal(gathers.length, 1);
    assert.equal(gathers[0].payload, "<speak>Welcome to A&amp;B. Press 1 for help, or press 4 for a callback.</speak>");
    assert.equal(gathers[0].payload_type, "ssml");
    assert.equal(gathers[0].timeout_millis, 8000);
    const call = getEngine().callById(started.sessionId);
    assert.equal(call.ivr_prompt, gathers[0].payload);

    const timeout = await gatherEnded(cc, started.sessionId, 0, { status: "timeout", digits: "" });
    assert.equal(timeout.retry, false);
    assert.equal(timeout.routedBy, "timeout");
    assert.equal(timeout.queueId, "q_referral");
    assert.equal(gatherRequests(requests).length, 1, "no second gather");
  });
});

test("a one-choice number sends one message without a break and still lets 1 and 4 work", async () => {
  await withStubTelnyx(async (requests) => {
    await sql("delete from webhook_events");
    await updateRoutingConfig({
      route: {
        phone_number: "+12028675300",
        label: "Single choice line",
        greeting: "Thank you for calling the QA line.",
        menu_prompt: null,
        queue_map: { "1": "q_triage" },
        default_queue: "q_referral",
        enabled: true,
      },
    });
    const cc = "cc-menu-one-choice";
    const started = await startInboundWebhook(cc);
    const gathers = gatherRequests(requests);
    assert.equal(gathers.length, 1);
    assert.equal(gathers[0].payload, "<speak>Thank you for calling the QA line. Press 1 to speak with someone.</speak>");
    assert.equal(gathers[0].payload_type, "ssml");
    assert.equal(gathers[0].timeout_millis, 8000);

    const routed = await dtmf(cc, "1", { role: "ivr", sessionId: started.sessionId, attempt: 0 });
    assert.equal(routed.routedBy, "1");
    assert.equal(routed.queueId, "q_triage");

    await sql("delete from webhook_events");
    const cc2 = "cc-menu-one-choice-timeout";
    const two = await startInboundWebhook(cc2);
    const timeout = await gatherEnded(cc2, two.sessionId, 0, { status: "invalid", digits: "" });
    assert.equal(timeout.retry, false);
    assert.equal(timeout.routedBy, "timeout");
    assert.equal(timeout.queueId, "q_referral");
    assert.equal(gatherRequests(requests).length, 2, "one gather per call, no second");

    await sql("delete from webhook_events");
    const cc3 = "cc-menu-one-choice-callback";
    const three = await startInboundWebhook(cc3);
    const cb = await dtmf(cc3, "4", { role: "ivr", sessionId: three.sessionId, attempt: 0 });
    assert.equal(cb.routedBy, "4");
    assert.notEqual(getEngine().callById(three.sessionId).state, "ivr");
    assert.equal(getEngine().snapshot().callbacks.length, 1);
  });
});

test("a valid key from the first attempt still routes once after the second attempt began", async () => {
  await withStubTelnyx(async () => {
    await sql("delete from webhook_events");
    const ccGather = "cc-menu-late-gather";
    const gathered = await startInboundWebhook(ccGather);
    const wrong = await dtmf(ccGather, "9", { role: "ivr", sessionId: gathered.sessionId, attempt: 0 });
    assert.equal(wrong.retry, true);
    assert.equal(getEngine().callById(gathered.sessionId).ivr_attempt, 1);
    const lateGather = await gatherEnded(ccGather, gathered.sessionId, 0, {
      digits: "2",
      status: "valid",
    });
    assert.equal(lateGather.routedBy, "2");
    assert.equal(lateGather.queueId, "q_referral");
    let call = await callRecord(gathered.sessionId);
    assert.equal(call.state, "queued");
    assert.equal(call.queue_id, "q_referral");
    const secondKey = await gatherEnded(ccGather, gathered.sessionId, 0, {
      digits: "3",
      status: "valid",
    });
    assert.equal(secondKey.ok, true);
    assert.equal(secondKey.routedBy, undefined);
    call = await callRecord(gathered.sessionId);
    assert.equal(call.queue_id, "q_referral");
    assert.equal(call.line_id, "q_referral");
    assert.equal(call.state, "queued");

    await sql("delete from webhook_events");
    const ccDtmf = "cc-menu-late-dtmf";
    const dialed = await startInboundWebhook(ccDtmf);
    const retryDtmf = await dtmf(ccDtmf, "9", { role: "ivr", sessionId: dialed.sessionId, attempt: 0 });
    assert.equal(retryDtmf.retry, true);
    const lateDtmf = await dtmf(ccDtmf, "3", {
      role: "ivr",
      sessionId: dialed.sessionId,
      attempt: 0,
    });
    assert.equal(lateDtmf.routedBy, "3");
    assert.equal(lateDtmf.queueId, "q_triage");
    call = await callRecord(dialed.sessionId);
    assert.equal(call.state, "queued");
    assert.equal(call.queue_id, "q_triage");
    const afterRoute = await gatherEnded(ccDtmf, dialed.sessionId, 1, {
      digits: "2",
      status: "valid",
    });
    assert.equal(afterRoute.ok, true);
    assert.equal(afterRoute.routedBy, undefined);
    call = await callRecord(dialed.sessionId);
    assert.equal(call.queue_id, "q_triage");
    assert.equal(call.state, "queued");
  });
});

test("once the menu is routed a second key does nothing in the engine", () => {
  const engine = createCallEngine();
  const started = engine.startInboundIvr({
    caller_number: "+14155550185",
    call_control_id: "cc-menu-second-key",
  });
  const routed = engine.routeIvr(started.call.id, "2", { attempt: 0 });
  assert.equal(routed.routed_by, "2");
  assert.equal(routed.queue.id, "q_referral");
  const second = engine.routeIvr(started.call.id, "3", { attempt: 1 });
  assert.equal(second.ignored, true);
  assert.equal(second.routed_by, undefined);
  const timeout = engine.routeIvr(started.call.id, "", { reason: "timeout", attempt: 1 });
  assert.equal(timeout.ignored, true);
  assert.equal(engine.callById(started.call.id).queue_id, "q_referral");
  assert.equal(engine.snapshot().callbacks.length, 0);
});

test("the same menu key from a DTMF webhook and a gather event routes once in either order", async () => {
  await withStubTelnyx(async () => {
    await sql("delete from webhook_events");
    const cc1 = "cc-menu-dup-gather-first";
    const first = await startInboundWebhook(cc1);
    const routed1 = await gatherEnded(cc1, first.sessionId, 0, { digits: "2", status: "valid" });
    assert.equal(routed1.routedBy, "2");
    assert.equal(routed1.queueId, "q_referral");
    const duplicate1 = await dtmf(cc1, "2", {
      role: "ivr",
      sessionId: first.sessionId,
      attempt: 0,
    });
    assert.equal(duplicate1.ok, true);
    assert.equal(duplicate1.routedBy, undefined);
    let call = await callRecord(first.sessionId);
    assert.equal(call.state, "queued");
    assert.equal(call.queue_id, "q_referral");
    assert.equal(call.line_id, "q_referral");

    await sql("delete from webhook_events");
    const cc2 = "cc-menu-dup-dtmf-first";
    const second = await startInboundWebhook(cc2);
    const routed2 = await dtmf(cc2, "2", {
      role: "ivr",
      sessionId: second.sessionId,
      attempt: 0,
    });
    assert.equal(routed2.routedBy, "2");
    assert.equal(routed2.queueId, "q_referral");
    const duplicate2 = await gatherEnded(cc2, second.sessionId, 0, {
      digits: "2",
      status: "valid",
    });
    assert.equal(duplicate2.ok, true);
    assert.equal(duplicate2.routedBy, undefined);
    call = await callRecord(second.sessionId);
    assert.equal(call.state, "queued");
    assert.equal(call.queue_id, "q_referral");
    assert.equal(call.line_id, "q_referral");

    await sql("delete from webhook_events");
    const cc3 = "cc-menu-dup-key-1";
    const third = await startInboundWebhook(cc3, "+12028675300", "+14155550186");
    const routed3 = await gatherEnded(cc3, third.sessionId, 0, { digits: "1", status: "valid" });
    assert.equal(routed3.routedBy, "1");
    assert.equal(routed3.queueId, "q_intake");
    await dtmf(cc3, "1", { role: "ivr", sessionId: third.sessionId, attempt: 0 });
    call = await callRecord(third.sessionId);
    assert.equal(call.state, "queued");
    assert.equal(call.queue_id, "q_intake");
    assert.equal(getEngine().snapshot().callbacks.length, 0);
  });
});

test("an old attempt timeout does nothing after the second attempt began", async () => {
  await withStubTelnyx(async (requests) => {
    await sql("delete from webhook_events");
    const cc = "cc-menu-stale-timeout";
    const started = await startInboundWebhook(cc);
    const callId = started.sessionId;
    const wrong = await dtmf(cc, "9", { role: "ivr", sessionId: callId, attempt: 0 });
    assert.equal(wrong.retry, true);
    const before = await callRecord(callId);
    assert.equal(before.ivr_attempt, 1);
    assert.equal(before.ivr_attempts, 1);
    const gathersBefore = gatherRequests(requests).length;
    assert.equal(gathersBefore, 2);

    const lateTimeout = await gatherEnded(cc, callId, 0, { status: "invalid", digits: "" });
    assert.equal(lateTimeout.ok, true);
    assert.equal(lateTimeout.routedBy, null);
    assert.equal(lateTimeout.retry, false);
    const after = await callRecord(callId);
    assert.equal(after.state, "ivr");
    assert.equal(after.ivr_stage, "reoffer");
    assert.equal(after.ivr_attempt, 1);
    assert.equal(after.ivr_attempts, 1);
    assert.equal(after.ivr_stuck_at, before.ivr_stuck_at);
    assert.equal(gatherRequests(requests).length, gathersBefore, "no extra gather is sent");

    const currentTimeout = await gatherEnded(cc, callId, 1, { status: "invalid", digits: "" });
    assert.equal(currentTimeout.routedBy, "timeout");
    assert.equal(currentTimeout.queueId, "q_intake");
    assert.equal((await callRecord(callId)).state, "queued");
  });
});

test("live menu fact: a silent gather ends as invalid with empty digits and goes straight to default", async () => {
  await withStubTelnyx(async (requests) => {
    await sql("delete from webhook_events");
    const cc = "cc-menu-silent-invalid";
    const started = await startInboundWebhook(cc);
    const callId = started.sessionId;
    const first = await gatherEnded(cc, callId, 0, { status: "invalid", digits: "" });
    assert.equal(first.retry, false);
    assert.equal(first.routedBy, "timeout");
    assert.equal(first.queueId, "q_intake");
    assert.equal(gatherRequests(requests).length, 1);
    const call = getEngine().callById(callId);
    assert.equal(call.state, "queued");
    assert.equal(call.ivr_choice, "timeout");
    assert.equal(getEngine().snapshot().callbacks.length, 0);
  });
});

test("live menu fact: a wrong key in gather.ended alone still gets the invalid words", async () => {
  await withStubTelnyx(async (requests) => {
    await sql("delete from webhook_events");
    const cc = "cc-menu-late-invalid";
    const started = await startInboundWebhook(cc);
    const routed = await gatherEnded(cc, started.sessionId, 0, {
      digits: "9",
      status: "invalid",
    });
    assert.equal(routed.retry, true);
    const gathers = gatherRequests(requests);
    assert.equal(gathers.length, 2);
    assert.equal(gathers[1].payload, INVALID_REPEAT_SSML);
    assert.equal(gathers[1].payload_type, "ssml");
  });
});

test("live menu fact: gather.ended and dtmf.received for the same press route only once", async () => {
  await withStubTelnyx(async (requests) => {
    await sql("delete from webhook_events");
    for (const order of ["gather-first", "dtmf-first"]) {
      const cc = `cc-menu-same-press-${order}`;
      const started = await startInboundWebhook(cc);
      const callId = started.sessionId;
      if (order === "gather-first") {
        const first = await gatherEnded(cc, callId, 0, { digits: "9", status: "invalid" });
        assert.equal(first.retry, true);
        const second = await dtmf(cc, "9", { role: "ivr", sessionId: callId, attempt: 0 });
        assert.equal(second.ok, true);
      } else {
        const first = await dtmf(cc, "9", { role: "ivr", sessionId: callId, attempt: 0 });
        assert.equal(first.retry, true);
        const second = await gatherEnded(cc, callId, 0, { digits: "9", status: "invalid" });
        assert.equal(second.ok, true);
      }
      const call = getEngine().callById(callId);
      assert.equal(call.ivr_attempt, 1);
      assert.equal(call.ivr_attempts, 1);
      assert.equal(call.state, "ivr");
      assert.equal(call.ivr_stage, "reoffer");
      const forCall = gatherRequests(requests).filter(
        (item) => item.client_state?.sessionId === callId,
      );
      assert.equal(forCall.length, 2, `${order}: exactly one re-offer`);
    }
  });
});

test("late valid key from the old attempt stops the newer gather first", async () => {
  await withStubTelnyx(async (requests) => {
    await sql("delete from webhook_events");
    const expected = { "1": "q_intake", "2": "q_referral" };
    for (const [digit, queueId] of Object.entries(expected)) {
      const cc = `cc-menu-late-stop-${digit}`;
      const started = await startInboundWebhook(cc);
      const callId = started.sessionId;
      const wrong = await dtmf(cc, "9", { role: "ivr", sessionId: callId, attempt: 0 });
      assert.equal(wrong.retry, true);
      assert.equal(
        gatherRequests(requests).filter((item) => item.path.includes(`/${cc}/`)).length,
        2,
      );
      const routed = await dtmf(cc, digit, { role: "ivr", sessionId: callId, attempt: 0 });
      assert.equal(routed.routedBy, digit);
      assert.equal(routed.queueId, queueId);
      assert.equal(getEngine().callById(callId).state, "queued");
      assert.equal(
        gatherRequests(requests).filter((item) => item.path.includes(`/${cc}/`)).length,
        2,
        "no third gather is sent",
      );
      const stops = requests.filter(
        (item) =>
          item.method === "POST" && item.path === `/v2/calls/${cc}/actions/gather_stop`,
      );
      assert.equal(stops.length, 1, `late ${digit} stops the newer gather once`);
      assert.ok(stops[0].body?.command_id, "gather_stop sends a command_id");
      const stopIndex = requests.indexOf(stops[0]);
      const secondGatherIndex = requests.findLastIndex(
        (item) =>
          item.method === "POST" &&
          item.path === `/v2/calls/${cc}/actions/gather_using_speak`,
      );
      assert.ok(secondGatherIndex >= 0 && stopIndex > secondGatherIndex);
    }
  });
});

test("refused gather_stop is ignored and the caller still reaches the line", async () => {
  await withStubTelnyx(
    async (requests) => {
      await sql("delete from webhook_events");
      const cc = "cc-menu-stop-422";
      const started = await startInboundWebhook(cc);
      const callId = started.sessionId;
      const wrong = await dtmf(cc, "9", { role: "ivr", sessionId: callId, attempt: 0 });
      assert.equal(wrong.retry, true);

      const routed = await dtmf(cc, "1", { role: "ivr", sessionId: callId, attempt: 0 });
      assert.equal(routed.routedBy, "1");
      assert.equal(routed.queueId, "q_intake");
      const call = getEngine().callById(callId);
      assert.equal(call.state, "queued");
      assert.ok(call.offered_agent_id, "call offered to an available agent");
      const stops = requests.filter(
        (item) =>
          item.method === "POST" && item.path === `/v2/calls/${cc}/actions/gather_stop`,
      );
      assert.equal(stops.length, 1, "refused gather_stop is not repeated unchanged");
    },
    { refuseGatherStop: true },
  );
});
