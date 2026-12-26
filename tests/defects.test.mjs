import test from "node:test";
import assert from "node:assert/strict";
import { createCallEngine } from "../lib/call-engine.mjs";
import {
  chooseOffers,
  positionOf,
  rankEntries,
  tick as tickLines,
  waitingFor,
} from "../lib/lines.mjs";
import {
  DEFAULT_BUSINESS_HOURS,
  destinationCheck,
  withinBusinessHours,
} from "../lib/routing.mjs";
import { createTelnyxClient } from "../lib/telnyx-client.mjs";
import { sql } from "../lib/db.mjs";
import {
  ensureRuntime,
  getCallWithLegs,
  getEngine,
  getFinishedStateForViewer,
  handleVoiceWebhook,
  mutate,
  readCenterRecords,
  resetRuntimeForTests,
  restartRuntimeForTests,
  saveTelnyxSettings,
} from "./helpers/center-harness.mjs";
import { requireViewer } from "../lib/viewer.mjs";

function bridge(engine, callerNumber, callControlId, agentId = "agt_maya") {
  const queued = engine.enqueueInbound({
    queue_id: "q_intake",
    caller_label: "Jordan Alvarez",
    caller_number: callerNumber,
    call_control_id: callControlId,
  });
  engine.answerQueued(agentId, queued.call.id);
  engine.attachControlId(queued.call.id, "agent", `agent-${callControlId}`);
  engine.onAgentAnswered(queued.call.id, `agent-${callControlId}`);
  engine.onBridged(queued.call.id);
  return queued.call.id;
}

test("D1/D17: failed or unconfirmed hold, mute, and DTMF leave the customer call alive", () => {
  const engine = createCallEngine();
  const callId = bridge(engine, "+14155550181", "cc-cust-d1");

  const held = engine.hold(callId);
  assert.equal(held.call.control_state.hold, "pending");
  assert.equal(held.call.state, "bridged");
  assert.equal(held.call.held, false);
  const failedHold = engine.confirmControl(callId, "hold", false);
  assert.equal(failedHold.call.state, "bridged");
  assert.equal(failedHold.call.held, false);
  assert.equal(failedHold.call.control_state.hold, "failed");
  // A confirmed hold flips the call to held; a failed unhold leaves it held.
  engine.hold(callId);
  engine.confirmControl(callId, "hold", true);
  assert.equal(engine.callById(callId).state, "held");
  assert.equal(engine.callById(callId).held, true);
  engine.unhold(callId);
  const failedUnhold = engine.confirmControl(callId, "unhold", false);
  assert.equal(failedUnhold.call.state, "held");
  assert.equal(failedUnhold.call.held, true);
  assert.equal(failedUnhold.call.control_state.hold, "failed");
  engine.unhold(callId);
  engine.confirmControl(callId, "unhold", true);
  assert.equal(engine.callById(callId).state, "bridged");
  assert.equal(engine.callById(callId).held, false);

  const muted = engine.mute(callId, true);
  assert.equal(muted.call.control_state.mute, "pending");
  assert.equal(muted.call.muted, false);
  const failedMute = engine.confirmControl(callId, "mute", false);
  assert.equal(failedMute.call.state, "bridged");
  assert.equal(failedMute.call.muted, false);
  assert.equal(failedMute.call.control_state.mute, "failed");

  const dtmf = engine.sendDtmf(callId, "5");
  assert.equal(dtmf.call.control_state.dtmf, "pending");
  engine.confirmControl(callId, "dtmf", false);
  const after = engine.callById(callId);
  assert.equal(after.state, "bridged");
  assert.equal(after.last_dtmf, null);
  assert.equal(after.control_state.dtmf, "failed");
});

test("D2: a webhook whose processing throws is retried, not discarded as duplicate", async () => {
  await resetRuntimeForTests();
  try {
    await ensureRuntime();
    const event = {
      data: {
        id: "evt-d2-retry-1",
        event_type: "call.initiated",
        payload: {
          call_control_id: "cc-d2-retry",
          direction: "incoming",
          from: "+14155550182",
          to: "+14155550190",
        },
      },
    };
    const first = await handleVoiceWebhook(event, {
      hooks: {
        afterStore() {
          throw new Error("simulated_processing_failure");
        },
      },
    });
    assert.equal(first.ok, false);
    assert.equal(first.status, 500);
    // A failed turn writes neither call state nor a dedupe row, so Telnyx can
    // retry the same event id.
    const afterFailedTurn = await readCenterRecords();
    assert.equal(
      Object.keys(afterFailedTurn).some((key) => key.startsWith("call:")),
      false,
    );
    assert.equal(afterFailedTurn["dedupe:evt-d2-retry-1"], undefined);
    const failedRows = await sql("select key from center_records where key = $1", [
      "dedupe:evt-d2-retry-1",
    ]);
    assert.equal(failedRows.length, 0);

    const second = await handleVoiceWebhook(event);
    assert.equal(second.ok, true);
    assert.notEqual(second.duplicate, true);
    const stored = await getCallWithLegs(second.sessionId);
    assert.equal(stored.call.state, "ivr");
    const doneRows = await sql("select value from center_records where key = $1", [
      "dedupe:evt-d2-retry-1",
    ]);
    assert.equal(doneRows.length, 1);

    const third = await handleVoiceWebhook(event);
    assert.equal(third.duplicate, true);
  } finally {
    await resetRuntimeForTests();
  }
});

test("D3: agent hangup during answer requeues an inbound caller and ends an outbound cleanly", () => {
  const engine = createCallEngine();
  for (const id of ["agt_luis", "agt_priya"]) engine.setAgentStatus(id, "Away");
  const queued = engine.enqueueInbound({
    queue_id: "q_intake",
    caller_number: "+14155550181",
    call_control_id: "cc-cust-d3",
  });
  engine.answerQueued("agt_maya", queued.call.id);
  engine.attachControlId(queued.call.id, "agent", "agent-d3");
  engine.onAgentAnswered(queued.call.id, "agent-d3");
  assert.equal(engine.callById(queued.call.id).state, "agent_answered");
  const requeued = engine.rejectQueued("agt_maya", queued.call.id);
  assert.equal(requeued.call.state, "queued");
  assert.equal(requeued.call.agent_id, null);
  assert.equal(engine.snapshot().agents.find((a) => a.id === "agt_maya").status, "Available");

  const outbound = engine.startOutbound({ agentId: "agt_maya", destination: "+14155550182" });
  engine.onAgentAnswered(outbound.call.id, "agent-out-d3");
  assert.equal(engine.callById(outbound.call.id).state, "customer_dialing");
  const ended = engine.rejectQueued("agt_maya", outbound.call.id);
  assert.equal(ended.call.state, "ended");
  assert.equal(ended.call.failure_reason, "agent_hung_up_before_answer");
  assert.equal(engine.snapshot().agents.find((a) => a.id === "agt_maya").status, "Available");
});

test("D5: staff endpoints are stored per agent and survive a restart without crossing agents", async () => {
  await resetRuntimeForTests();
  try {
    await ensureRuntime();
    await saveTelnyxSettings({
      agentId: "agt_luis",
      agentEndpoint: "sip:luis.qa@sip.example.invalid;secure=srtp",
      connectionId: "conn_d5",
      fromNumber: "+12127654321",
    });
    assert.equal(
      getEngine().snapshot().agents.find((a) => a.id === "agt_luis").endpoint_value,
      "sip:luis.qa@sip.example.invalid;secure=srtp",
    );
    assert.equal(
      getEngine().snapshot().agents.find((a) => a.id === "agt_maya").endpoint_value,
      "+14155550101",
    );
    const records = await readCenterRecords();
    assert.equal(records["agent:agt_luis"].endpoint_value, "sip:luis.qa@sip.example.invalid;secure=srtp");
    assert.equal(records["agent:agt_maya"].endpoint_value, "+14155550101");
    const rows = await sql("select value from center_records where key = $1", ["agent:agt_luis"]);
    assert.equal(JSON.parse(rows[0].value).endpoint_value, "sip:luis.qa@sip.example.invalid;secure=srtp");

    // Simulate a process restart: close the app and reopen from the store.
    await restartRuntimeForTests();
    assert.equal(
      getEngine().snapshot().agents.find((a) => a.id === "agt_luis").endpoint_value,
      "sip:luis.qa@sip.example.invalid;secure=srtp",
    );
    assert.equal(
      getEngine().snapshot().agents.find((a) => a.id === "agt_maya").endpoint_value,
      "+14155550101",
    );
  } finally {
    await resetRuntimeForTests();
  }
});

test("D6: voicemail or an unverified machine answer never bridges until a human accepts", () => {
  const engine = createCallEngine();
  const queued = engine.enqueueInbound({
    queue_id: "q_intake",
    caller_number: "+14155550181",
    call_control_id: "cc-cust-d6",
  });
  engine.answerQueued("agt_maya", queued.call.id);
  const machine = engine.onAgentAnswered(queued.call.id, "agent-d6", { machine: true });
  assert.equal(machine.awaitingAcceptance, true);
  assert.equal(machine.machineDetected, true);
  assert.equal(machine.commands.length, 0);
  assert.equal(engine.callById(queued.call.id).state, "agent_answered");
  const accepted = engine.acceptAgentLeg(queued.call.id);
  assert.equal(accepted.commands[0].type, "bridge");

  const engine2 = createCallEngine();
  const second = engine2.enqueueInbound({
    queue_id: "q_intake",
    caller_number: "+14155550182",
    call_control_id: "cc-cust-d6-b",
  });
  engine2.answerQueued("agt_maya", second.call.id);
  const waiting = engine2.onAgentAnswered(second.call.id, "agent-d6-b", { requireAcceptance: true });
  assert.equal(waiting.awaitingAcceptance, true);
  assert.equal(waiting.commands.length, 0);
  assert.equal(engine2.callById(second.call.id).state, "agent_answered");
  assert.equal(engine2.acceptAgentLeg(second.call.id).commands[0].type, "bridge");
});

test("D6: an unanswered acceptance wait expires, requeues the caller, and frees the agent", () => {
  const engine = createCallEngine();
  const queued = engine.enqueueInbound({
    queue_id: "q_intake",
    caller_number: "+14155550183",
    call_control_id: "cc-cust-d6-expire",
  });
  engine.answerQueued("agt_maya", queued.call.id);
  const waiting = engine.onAgentAnswered(queued.call.id, "agent-d6-expire", {
    requireAcceptance: true,
  });
  assert.equal(waiting.awaitingAcceptance, true);
  assert.ok(engine.callById(queued.call.id).acceptance_started_at);
  assert.equal(engine.expireAcceptance(Date.now(), 30).expired.length, 0);

  const late = engine.expireAcceptance(Date.now() + 31000, 30);
  assert.equal(late.expired.length, 1);
  assert.equal(late.expired[0].reason, "acceptance_timeout");
  assert.ok(late.commands.some((item) => item.type === "hangup" && item.role === "agent"));
  const call = engine.callById(queued.call.id);
  assert.equal(call.state, "queued");
  assert.equal(call.acceptance_required, false);
  assert.equal(call.acceptance_started_at, null);
  const maya = engine.snapshot().agents.find((agent) => agent.id === "agt_maya");
  assert.equal(maya.status, "Available");
});

test("D9: live state persists to relational tables and restores after a restart", async () => {
  await resetRuntimeForTests();
  try {
    await ensureRuntime();
    const started = await mutate((engine) =>
      engine.startOutbound({ agentId: "agt_maya", destination: "+14155550181" }),
    );
    const callId = started.call.id;
    const versionRows = await sql("select version from center_version where id = 'main'");
    assert.ok(Number(versionRows[0]?.version ?? 0) >= 1);
    const callRows = await sql("select key, value from center_records where key = $1", [`call:${callId}`]);
    assert.equal(callRows.length, 1);
    const storedCall = JSON.parse(callRows[0].value);
    assert.equal(storedCall.id, callId);
    assert.equal(storedCall.agent_id, "agt_maya");
    assert.equal(storedCall.state, started.call.state);
    const configRows = await sql("select key, value from center_records where key like 'agent:%'");
    assert.ok(configRows.length >= 4);

    await restartRuntimeForTests();
    const restored = getEngine().callById(callId);
    assert.ok(restored);
    assert.equal(restored.agent_id, "agt_maya");
    assert.equal(restored.state, started.call.state);
    assert.equal(
      getEngine().snapshot().agents.find((a) => a.id === "agt_maya").status,
      "Busy",
    );
  } finally {
    await resetRuntimeForTests();
  }
});

test("D11: dial path refuses blocked evaluation endpoints already stored on an agent", async () => {
  const previousKey = process.env.TELNYX_API_KEY;
  process.env.TELNYX_API_KEY = "test-key";
  try {
    await resetRuntimeForTests();
    await ensureRuntime();
    await saveTelnyxSettings({ connectionId: "conn_d11", fromNumber: "+12127654321" });
    await mutate((engine) => engine.setAgentEndpoint("agt_maya", "pstn", "+12028675302"));
    await assert.rejects(
      () =>
        mutate((engine) =>
          engine.startOutbound({ agentId: "agt_maya", destination: "+12127654322" }),
        ),
      (error) => {
        assert.equal(error.code, "STAFF_PHONE_AI_ASSISTANT");
        return true;
      },
    );
    const snapshot = getEngine().snapshot();
    assert.equal(snapshot.calls.length, 0);
    const finished = await getFinishedStateForViewer({ role: "admin" });
    const call = finished.calls.find((item) => item.caller_number === "+12127654322");
    assert.ok(call);
    assert.equal(call.state, "ended");
    assert.equal(call.failure_reason, "dial_failed");
    assert.equal(snapshot.agents.find((a) => a.id === "agt_maya").status, "Available");
  } finally {
    if (previousKey === undefined) delete process.env.TELNYX_API_KEY;
    else process.env.TELNYX_API_KEY = previousKey;
    await sql("delete from telnyx_settings").catch(() => {});
    await resetRuntimeForTests();
  }
});

test("D12: IVR routes by dialed number and Telnyx number listing fetches every page", async () => {
  const engine = createCallEngine();
  engine.upsertRoute({
    phone_number: "+12028675300",
    label: "QA route",
    greeting: "Thank you for calling the QA line.",
    queue_map: { "1": "q_triage" },
    default_queue: "q_referral",
    enabled: true,
  });
  const started = engine.startInboundIvr({
    caller_number: "+14155550181",
    destination_number: "+12028675300",
    call_control_id: "cc-route-1",
  });
  assert.match(started.menu_prompt, /QA line/);
  assert.equal(started.valid_digits, "14");
  const routed = engine.routeIvr(started.call.id, "1");
  assert.equal(routed.queue.id, "q_triage");

  const second = engine.startInboundIvr({
    caller_number: "+14155550181",
    destination_number: "+12028675300",
    call_control_id: "cc-route-2",
  });
  // One-choice route: no empty second message, so the first timeout routes
  // straight to the default line. The standalone engine keeps state in "ivr"
  // (the Center line rules move it to queued), so the routed stage is what
  // makes a later timeout do nothing.
  const firstTimeout = engine.routeIvr(second.call.id, "", { reason: "timeout" });
  assert.equal(firstTimeout.retry, undefined);
  assert.equal(firstTimeout.queue.id, "q_referral");
  assert.equal(firstTimeout.routed_by, "timeout");
  const fallback = engine.routeIvr(second.call.id, "", { reason: "timeout" });
  assert.equal(fallback.retry, undefined);
  assert.equal(fallback.ignored, true);
  assert.equal(fallback.queue, undefined);
  assert.equal(engine.callById(second.call.id).queue_id, "q_referral");

  const urls = [];
  const all = [
    { id: "n1", phone_number: "+12127654321" },
    { id: "n2", phone_number: "+12127654322" },
    { id: "n3", phone_number: "+12127654323" },
  ];
  const client = createTelnyxClient({
    env: { TELNYX_API_KEY: "test-key" },
    fetchImpl: async (url) => {
      urls.push(String(url));
      const pageNumber = Number(new URL(url).searchParams.get("page[number]") || 1);
      const size = 2;
      return new Response(
        JSON.stringify({
          data: all.slice((pageNumber - 1) * size, pageNumber * size),
          meta: { total_pages: 2, total_results: 3, page_number: pageNumber, page_size: size },
        }),
        { status: 200 },
      );
    },
  });
  const listed = await client.listPhoneNumbers({ pageSize: 2 });
  assert.equal(listed.data.length, 3);
  assert.equal(listed.meta.pages_fetched, 2);
  assert.equal(urls.length, 2);
  assert.match(urls[0], /page\[number\]=1/);
  assert.match(urls[1], /page\[number\]=2/);
});

test("D14: requireViewer fails closed without a valid session and allows only direct local dev", async () => {
  // Legacy promise: the local-direct fallback only exists with person sign-in off.
  const previousPersonLogin = process.env.CC_PERSON_LOGIN;
  process.env.CC_PERSON_LOGIN = "0";
  const previousPassword = process.env.CC_OPERATOR_PASSWORD;
  const previousCursor = process.env.CURSOR_APP_ID;
  const previousNodeEnv = process.env.NODE_ENV;
  delete process.env.CC_OPERATOR_PASSWORD;
  delete process.env.CURSOR_APP_ID;
  delete process.env.NODE_ENV;
  try {
    const hosted = new Request("https://contact-center.example/api/state", {
      headers: { host: "contact-center.example" },
    });
    const denied = await requireViewer(hosted);
    assert.equal(denied instanceof Response, true);
    assert.equal(denied.status, 401);

    const forged = new Request("http://127.0.0.1:3100/api/state", {
      headers: { host: "127.0.0.1:3100", cookie: "cc_operator_session=garbage" },
    });
    const forgedViewer = await requireViewer(forged);
    assert.equal(forgedViewer instanceof Response, true);
    assert.equal(forgedViewer.status, 401);

    const local = new Request("http://127.0.0.1:3100/api/state", {
      headers: { host: "127.0.0.1:3100" },
    });
    const viewer = await requireViewer(local);
    assert.equal(viewer.role, "admin");
    assert.equal(viewer.localDev, true);
  } finally {
    if (previousPersonLogin === undefined) delete process.env.CC_PERSON_LOGIN;
    else process.env.CC_PERSON_LOGIN = previousPersonLogin;
    if (previousPassword !== undefined) process.env.CC_OPERATOR_PASSWORD = previousPassword;
    if (previousCursor !== undefined) process.env.CURSOR_APP_ID = previousCursor;
    if (previousNodeEnv !== undefined) process.env.NODE_ENV = previousNodeEnv;
  }
});

test("D15: outbound destinations are validated on the server", () => {
  const engine = createCallEngine();
  assert.throws(
    () => engine.startOutbound({ agentId: "agt_maya", destination: "5551234" }),
    (error) => error.code === "DESTINATION_INVALID",
  );
  assert.throws(
    () => engine.startOutbound({ agentId: "agt_maya", destination: "+19005550100" }),
    (error) => error.code === "DESTINATION_PREMIUM",
  );
  assert.equal(destinationCheck("+13215550199").ok, true);
});

test("D22: queue wait position, overflow, and after-hours routing work", () => {
  const now = Date.parse("2026-12-24T15:00:00.000Z");
  const iso = (ms) => new Date(ms).toISOString();
  const lines = [
    {
      id: "q_intake",
      name: "General Support",
      skill: "intake",
      priority: 5,
      max_wait_seconds: 30,
      overflow_queue_id: "q_triage",
      max_waiting: null,
      business_hours: DEFAULT_BUSINESS_HOURS,
      after_hours_message: "Our office is currently closed.",
    },
    {
      id: "q_triage",
      name: "Tier 2 Triage",
      skill: "triage",
      priority: 8,
      max_wait_seconds: 600,
      overflow_queue_id: null,
      max_waiting: null,
      business_hours: null,
    },
  ];
  const first = {
    id: "c-q1",
    state: "queued",
    queue_id: "q_intake",
    line_id: "q_intake",
    skill: "intake",
    priority: 5,
    caller_number: "+14155550181",
    waiting_since: iso(now - 60_000),
    wait_entered_at: iso(now - 60_000),
    created_at: iso(now - 60_000),
    last_offer_clip_at: iso(now - 40_000),
    last_clip_at: iso(now - 40_000),
    last_position: 1,
    overflow_count: 0,
  };
  const second = {
    id: "c-q2",
    state: "queued",
    queue_id: "q_intake",
    line_id: "q_intake",
    skill: "intake",
    priority: 5,
    caller_number: "+14155550182",
    waiting_since: iso(now),
    wait_entered_at: iso(now),
    created_at: iso(now),
    last_offer_clip_at: null,
    last_clip_at: null,
    last_position: null,
    overflow_count: 0,
  };
  const state = {
    lines,
    agents: [
      {
        id: "a_triage",
        status: "Available",
        signed_in: true,
        browser_present: true,
        skills: [{ skill: "triage", proficiency: 9 }],
        ready_since: iso(now - 10_000),
      },
    ],
    calls: [first, second],
    callbacks: [],
  };
  assert.equal(waitingFor(state, "q_intake"), 2);
  assert.equal(positionOf(state, second, now), 2);

  const moved = tickLines(state, now);
  const movedCall = moved.state.calls.find((call) => call.id === "c-q1");
  assert.equal(movedCall.queue_id, "q_triage");
  assert.equal(movedCall.line_id, "q_triage");
  assert.equal(movedCall.skill, "triage");
  assert.equal(movedCall.overflow_count, 1);
  assert.equal(movedCall.waiting_since, first.waiting_since);
  assert.equal(movedCall.wait_entered_at, iso(now));
  assert.ok(moved.events.some((event) => event.type === "overflowed" && event.callId === "c-q1"));
  const say = moved.commands.find((command) => command.type === "say" && command.callId === "c-q1");
  assert.ok(say);
  assert.deepEqual(say.clips, ["overflow_notice", "callback_offer"]);

  const engine = createCallEngine();
  engine.upsertQueue({
    id: "q_intake",
    max_wait_seconds: 30,
    overflow_queue_id: "q_triage",
    business_hours: DEFAULT_BUSINESS_HOURS,
    after_hours_message: "Our office is currently closed.",
  });
  engine.upsertRoute({
    phone_number: "+12028675300",
    business_hours: DEFAULT_BUSINESS_HOURS,
    after_hours_message: "Our office is currently closed.",
  });
  const mondayNoonEastern = Date.parse("2026-12-21T17:00:00Z");
  const saturday = Date.parse("2026-12-26T17:00:00Z");
  assert.equal(withinBusinessHours(DEFAULT_BUSINESS_HOURS, mondayNoonEastern), true);
  assert.equal(withinBusinessHours(DEFAULT_BUSINESS_HOURS, saturday), false);
  const afterHours = engine.startInboundIvr({
    caller_number: "+14155550183",
    destination_number: "+12028675300",
    call_control_id: "cc-after",
    now: saturday,
  });
  assert.equal(afterHours.after_hours, true);
  assert.match(afterHours.menu_prompt, /closed/i);
});

test("D23: priority ordering, earliest-ready selection, and editable agents/queues/routes", () => {
  const now = Date.parse("2026-12-24T15:00:00.000Z");
  const iso = (ms) => new Date(ms).toISOString();
  const line = {
    id: "q_intake",
    name: "General Support",
    skill: "intake",
    priority: 5,
    max_wait_seconds: 600,
    max_waiting: null,
    overflow_queue_id: null,
    business_hours: null,
  };
  const low = {
    id: "c-low",
    state: "queued",
    queue_id: "q_intake",
    line_id: "q_intake",
    skill: "intake",
    priority: 1,
    caller_number: "+14155550181",
    waiting_since: iso(now - 10_000),
    wait_entered_at: iso(now - 10_000),
    created_at: iso(now - 10_000),
    last_offer_clip_at: null,
    last_clip_at: null,
    last_position: null,
    overflow_count: 0,
  };
  const high = {
    id: "c-high",
    state: "queued",
    queue_id: "q_intake",
    line_id: "q_intake",
    skill: "intake",
    priority: 9,
    caller_number: "+14155550182",
    waiting_since: iso(now),
    wait_entered_at: iso(now),
    created_at: iso(now),
    last_offer_clip_at: null,
    last_clip_at: null,
    last_position: null,
    overflow_count: 0,
  };
  const waitingState = {
    lines: [line],
    agents: [],
    calls: [low, high],
    callbacks: [],
  };
  assert.equal(positionOf(waitingState, high, now), 1);
  assert.equal(positionOf(waitingState, low, now), 2);
  assert.deepEqual(
    rankEntries(waitingState, now).map((entry) => entry.id),
    ["c-high", "c-low"],
  );

  const readyState = {
    lines: [line],
    agents: [
      {
        id: "a_old",
        status: "Available",
        signed_in: true,
        browser_present: true,
        skills: [{ skill: "intake", proficiency: 8 }],
        ready_since: iso(now - 60_000),
      },
      {
        id: "a_new",
        status: "Available",
        signed_in: true,
        browser_present: true,
        skills: [{ skill: "intake", proficiency: 8 }],
        ready_since: iso(now - 10_000),
      },
    ],
    calls: [
      {
        ...low,
        id: "c-wait",
        caller_number: "+14155550183",
        waiting_since: iso(now),
        wait_entered_at: iso(now),
        created_at: iso(now),
      },
    ],
    callbacks: [],
  };
  const offers = chooseOffers(readyState, now);
  assert.equal(offers.length, 1);
  assert.equal(offers[0].agentId, "a_old");

  const custom = createCallEngine({
    agents: [
      {
        id: "a_old",
        display_name: "Older Idle",
        role_label: "Agent",
        skills: [{ skill: "intake", proficiency: 8 }],
        status: "Available",
        endpoint_type: "pstn",
        pstn_endpoint: "+12127654321",
        sip_endpoint: "sip:old@sip.example.invalid",
        endpoint_value: "+12127654321",
        ready_since: iso(now - 60_000),
      },
      {
        id: "a_new",
        display_name: "Newer Idle",
        role_label: "Agent",
        skills: [{ skill: "intake", proficiency: 8 }],
        status: "Available",
        endpoint_type: "pstn",
        pstn_endpoint: "+12127654322",
        sip_endpoint: "sip:new@sip.example.invalid",
        endpoint_value: "+12127654322",
        ready_since: iso(now - 10_000),
      },
    ],
  });
  custom.upsertAgent({ id: "a_old", status: "Away" });
  assert.equal(custom.snapshot().agents.find((a) => a.id === "a_old").status, "Away");
  custom.upsertQueue({ id: "q_intake", priority: 12 });
  assert.equal(custom.snapshot().queues.find((q) => q.id === "q_intake").priority, 12);
  custom.upsertRoute({ phone_number: "+13125550123", default_queue: "q_triage" });
  assert.equal(
    custom.snapshot().routes.find((route) => route.phone_number === "+13125550123").default_queue,
    "q_triage",
  );
  custom.removeRoute("+13125550123");
  assert.equal(custom.snapshot().routes.some((route) => route.phone_number === "+13125550123"), false);
});

test("replayed call.answered cannot regress a bridged or held call", () => {
  const engine = createCallEngine();
  const callId = bridge(engine, "+14155550181", "cc-replay");
  const controlId = "agent-cc-replay";
  const replay = engine.onAgentAnswered(callId, controlId, { requireAcceptance: true });
  assert.equal(replay.commands.length, 0);
  assert.equal(engine.callById(callId).state, "bridged");
  engine.hold(callId);
  engine.confirmControl(callId, "hold", true);
  assert.equal(engine.callById(callId).state, "held");
  const replayHeld = engine.onAgentAnswered(callId, controlId);
  assert.equal(replayHeld.commands.length, 0);
  assert.equal(engine.callById(callId).state, "held");
  const replayCustomer = engine.onCustomerAnswered(callId, "cc-replay", controlId);
  assert.equal(replayCustomer.commands.length, 0);
  assert.equal(engine.callById(callId).state, "held");
});

test("voice webhook keeps pending until state save and dedupes noise in one write", async () => {
  await resetRuntimeForTests();
  try {
    await ensureRuntime();
    const event = {
      data: {
        id: "evt-atomic-start",
        event_type: "call.initiated",
        payload: {
          call_control_id: "cc-atomic",
          direction: "incoming",
          from: "+14155550182",
          to: "+14155550190",
        },
      },
    };
    const seenDuring = [];
    const started = await handleVoiceWebhook(event, {
      hooks: {
        async afterStore() {
          // The hook runs before the saved Center turn, so no dedupe row or
          // call state exists yet.
          const all = await readCenterRecords();
          seenDuring.push({
            dedupe: Boolean(all["dedupe:evt-atomic-start"]),
            calls: Object.keys(all).filter((key) => key.startsWith("call:")),
          });
        },
      },
    });
    assert.equal(started.ok, true);
    assert.deepEqual(seenDuring, [{ dedupe: false, calls: [] }]);
    // The call state and the webhook dedupe row commit in the same saved turn.
    const stored = await getCallWithLegs(started.sessionId);
    assert.equal(stored.call.state, "ivr");
    const dedupeRows = await sql("select value from center_records where key = $1", [
      "dedupe:evt-atomic-start",
    ]);
    assert.equal(dedupeRows.length, 1);
    const versionRows = await sql("select version from center_version where id = 'main'");
    const versionAfterStart = Number(versionRows[0].version);
    const duplicate = await handleVoiceWebhook(event);
    assert.equal(duplicate.duplicate, true);
    const versionAfterDuplicate = await sql("select version from center_version where id = 'main'");
    assert.equal(Number(versionAfterDuplicate[0].version), versionAfterStart);

    const noise = {
      data: {
        id: "evt-atomic-noise",
        event_type: "conference.floor.changed",
        payload: { call_control_id: "cc-x" },
      },
    };
    const firstNoise = await handleVoiceWebhook(noise);
    assert.equal(firstNoise.ok, true);
    assert.equal(firstNoise.ignored, "conference.floor.changed");
    const secondNoise = await handleVoiceWebhook(noise);
    assert.equal(secondNoise.ok, true);
    assert.equal(secondNoise.ignored, "conference.floor.changed");
    const noiseRows = await sql("select key from center_records where key = $1", [
      "dedupe:evt-atomic-noise",
    ]);
    assert.equal(noiseRows.length, 0);
    const versionAfterNoise = await sql("select version from center_version where id = 'main'");
    assert.equal(Number(versionAfterNoise[0].version), versionAfterStart);
  } finally {
    await resetRuntimeForTests();
  }
});
