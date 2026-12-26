import test from "node:test";
import assert from "node:assert/strict";
import { encodeClientState, decodeClientState } from "../lib/client-state.mjs";
import {
  drainSenderAt,
  ensureRuntime,
  getCallWithLegs,
  getEngine,
  getFinishedStateForViewer,
  getPublicState,
  handleVoiceWebhook,
  mutate,
  processQueueTick,
  readCenterRecords,
  reconcileWithTelnyx,
  resetRuntimeForTests,
  saveTelnyxSettings,
  seedCenterRecords,
} from "./helpers/center-harness.mjs";
import { sql } from "../lib/db.mjs";

async function withLiveApi(fn) {
  const previous = {
    key: process.env.TELNYX_API_KEY,
    connectionId: process.env.TELNYX_CONNECTION_ID,
    fromNumber: process.env.TELNYX_FROM_NUMBER,
    publicUrl: process.env.APP_PUBLIC_URL,
  };
  const originalFetch = globalThis.fetch;
  const calls = [];
  const conferenceParticipants = new Map();
  const seenJoinCommands = new Map();
  let conferenceCounter = 0;
  let dialCounter = 0;

  process.env.TELNYX_API_KEY = "test-key";
  process.env.TELNYX_CONNECTION_ID = "";
  process.env.TELNYX_FROM_NUMBER = "";
  process.env.APP_PUBLIC_URL = "https://app.example.test";
  globalThis.fetch = async (url, options = {}) => {
    const target = new URL(String(url));
    const method = (options.method || "GET").toUpperCase();
    const body = options.body ? JSON.parse(options.body) : null;
    calls.push({ method, path: target.pathname, body, auth: options.headers?.Authorization });

    if (method === "POST" && target.pathname === "/v2/calls") {
      dialCounter += 1;
      return new Response(JSON.stringify({ data: { call_control_id: `cc-dial-${dialCounter}` } }), {
        status: 200,
      });
    }
    if (method === "POST" && target.pathname === "/v2/conferences") {
      conferenceCounter += 1;
      return new Response(JSON.stringify({ data: { id: `conf-live-${conferenceCounter}` } }), {
        status: 200,
      });
    }
    const joinMatch = target.pathname.match(/^\/v2\/conferences\/([^/]+)\/actions\/join$/);
    if (method === "POST" && joinMatch) {
      // Telnyx ignores commands whose command_id repeated within 60 seconds.
      const commandId = body?.command_id;
      const seenAt = commandId ? seenJoinCommands.get(commandId) : null;
      const duplicate = seenAt != null && Date.now() - seenAt < 60_000;
      if (!duplicate) {
        if (commandId) seenJoinCommands.set(commandId, Date.now());
        const conferenceId = decodeURIComponent(joinMatch[1]);
        const list = conferenceParticipants.get(conferenceId) ?? [];
        if (!list.includes(body?.call_control_id)) list.push(body?.call_control_id);
        conferenceParticipants.set(conferenceId, list);
      }
      return new Response(JSON.stringify({ data: { result: "ok" } }), { status: 200 });
    }
    return new Response(JSON.stringify({ data: { result: "ok" } }), { status: 200 });
  };

  try {
    await sql("delete from telnyx_settings").catch(() => {});
    await resetRuntimeForTests();
    await ensureRuntime();
    await saveTelnyxSettings({
      connectionId: "conn-cc-live",
      fromNumber: "+12028675300",
      autoRing: false,
    });
    await mutate((current) => {
      current.setAgentEndpoint("agt_maya", "pstn", "+12127654321");
    });
    await fn(calls, {
      nextConference: () => `conf-live-${conferenceCounter + 1}`,
      conferenceParticipants,
    });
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

function realAgent(calls, callId) {
  return calls.find(
    (item) =>
      item.method === "POST" &&
      item.path === "/v2/calls" &&
      item.body?.client_state &&
      decodeClientState(item.body.client_state)?.sessionId === callId &&
      decodeClientState(item.body.client_state)?.role === "agent",
  );
}

async function startLiveBridgedCall(calls, { customerControlId, agentControlId }) {
  const queued = await mutate((current) =>
    current.enqueueInbound({
      queue_id: "q_intake",
      caller_label: "Jordan Alvarez",
      caller_number: "+12028675302",
      call_control_id: customerControlId,
    }),
  );
  await mutate((current) => current.answerQueued("agt_maya", queued.call.id));
  const dial = realAgent(calls, queued.call.id);
  assert.ok(dial, "agent dial request was sent");
  const agentState = encodeClientState({
    role: "agent",
    sessionId: queued.call.id,
    customerNumber: "+12028675302",
    customerCallControlId: customerControlId,
  });
  const answered = await handleVoiceWebhook({
    data: {
      id: `evt-agent-answered-${Date.now()}`,
      event_type: "call.answered",
      payload: {
        call_control_id: agentControlId,
        direction: "outgoing",
        client_state: agentState,
      },
    },
  });
  assert.equal(answered.ok, true);
  // Answering machine detection is its own documented webhook.
  const amd = await handleVoiceWebhook({
    data: {
      id: `evt-agent-amd-${Date.now()}`,
      event_type: "call.machine.detection.ended",
      payload: {
        call_control_id: agentControlId,
        result: "human",
        client_state: agentState,
      },
    },
  });
  assert.equal(amd.ok, true);
  return queued.call.id;
}

function hangupCommandsSince(calls, before) {
  return calls
    .slice(before)
    .filter((item) => item.method === "POST" && item.path.endsWith("/actions/hangup"));
}

test("re-answering after a failed agent leg requires a changed phone and a new dial command id", async () => {
  await withLiveApi(async (calls) => {
    const queued = await mutate((current) => {
      for (const id of ["agt_luis", "agt_priya"]) current.setAgentStatus(id, "Away");
      return current.enqueueInbound({
        queue_id: "q_intake",
        caller_label: "Jordan Alvarez",
        caller_number: "+14155550181",
        call_control_id: "cc-retry-customer",
      });
    });
    await mutate((current) => current.answerQueued("agt_maya", queued.call.id));
    const firstDial = realAgent(calls, queued.call.id);
    assert.ok(firstDial, "first agent dial was sent");

    await handleVoiceWebhook({
      data: {
        id: `evt-agent-fail-retry-${Date.now()}`,
        event_type: "call.hangup",
        payload: {
          call_control_id: "cc-dial-1",
          hangup_cause: "normal_clearing",
          client_state: encodeClientState({
            role: "agent",
            sessionId: queued.call.id,
          }),
        },
      },
    });
    assert.equal(getEngine().callById(queued.call.id).state, "queued");

    await assert.rejects(
      () => mutate((current) => current.answerQueued("agt_maya", queued.call.id)),
      /did not answer this call/,
    );
    await mutate((current) => {
      current.setAgentEndpoint("agt_maya", "pstn", "+12127654322");
    });
    await mutate((current) => current.answerQueued("agt_maya", queued.call.id));
    const dials = calls.filter(
      (item) =>
        item.method === "POST" &&
        item.path === "/v2/calls" &&
        (item.body?.to === "+12127654321" || item.body?.to === "+12127654322"),
    );
    assert.equal(dials.length, 2);
    assert.equal(dials[1].body.to, "+12127654322");
    assert.notEqual(dials[0].body.command_id, dials[1].body.command_id);
  });
});

test("live IVR sends answer and one ssml gather_using_speak, re-offers a wrong key once, and dials the agent after DTMF", async () => {
  await withLiveApi(async (calls) => {
    await saveTelnyxSettings({
      connectionId: "conn-cc-live",
      fromNumber: "+12028675300",
      autoRing: true,
    });
    const started = await handleVoiceWebhook({
      data: {
        id: `evt-live-ivr-${Date.now()}`,
        event_type: "call.initiated",
        payload: {
          call_control_id: "cc-customer-ivr",
          direction: "incoming",
          from: "+12028675302",
          to: "+12028675300",
        },
      },
    });
    assert.equal(started.ok, true);
    const callId = started.sessionId;

    const answer = calls.find((item) => item.path === "/v2/calls/cc-customer-ivr/actions/answer");
    assert.ok(answer, "answer action was sent");
    assert.equal(typeof answer.body.command_id, "string");
    assert.ok(answer.body.command_id.length > 0);
    assert.equal(
      calls.filter((item) => item.path === "/v2/calls/cc-customer-ivr/actions/gather_using_speak").length,
      0,
      "no gather is sent before the call is answered",
    );

    const answered = await handleVoiceWebhook({
      data: {
        id: `evt-live-ivr-answered-${Date.now()}`,
        event_type: "call.answered",
        payload: { call_control_id: "cc-customer-ivr" },
      },
    });
    assert.equal(answered.ok, true);

    const firstGather = calls.find(
      (item) => item.path === "/v2/calls/cc-customer-ivr/actions/gather_using_speak",
    );
    assert.ok(firstGather, "first gather action was sent");
    assert.equal(firstGather.body.payload_type, "ssml");
    assert.equal(
      firstGather.body.payload,
      "<speak>Thank you for calling Contact Center. Press 1 to speak with someone.<break time=\"4s\"/>Press 2 for billing, 3 for tier 2 triage, or 4 to request a callback. Or stay on the line.</speak>",
    );
    assert.equal(firstGather.body.valid_digits, "1234");
    assert.equal(firstGather.body.timeout_millis, 8000);
    assert.equal(firstGather.body.maximum_tries, 1);
    assert.equal(firstGather.body.minimum_digits, 1);
    assert.equal(firstGather.body.maximum_digits, 1);
    assert.equal(typeof firstGather.body.command_id, "string");
    assert.notEqual(firstGather.body.command_id, answer.body.command_id);
    assert.deepEqual(decodeClientState(firstGather.body.client_state), {
      role: "ivr",
      sessionId: callId,
      attempt: 0,
    });
    assert.equal(firstGather.auth, "Bearer test-key");

    // A wrong key repeats the choices once without the greeting.
    const invalid = await handleVoiceWebhook({
      data: {
        id: `evt-live-dtmf-invalid-${Date.now()}`,
        event_type: "call.dtmf.received",
        payload: {
          call_control_id: "cc-customer-ivr",
          digit: "9",
          client_state: firstGather.body.client_state,
        },
      },
    });
    assert.equal(invalid.retry, true);
    const gathers = calls.filter(
      (item) => item.path === "/v2/calls/cc-customer-ivr/actions/gather_using_speak",
    );
    assert.equal(gathers.length, 2);
    assert.equal(
      gathers[1].body.payload,
      "<speak>That was not a valid choice. Press 2 for billing, 3 for tier 2 triage, or 4 to request a callback. Or stay on the line.</speak>",
    );
    assert.equal(gathers[1].body.payload_type, "ssml");
    assert.equal(gathers[1].body.timeout_millis, 8000);
    assert.notEqual(gathers[1].body.command_id, gathers[0].body.command_id);
    assert.equal(decodeClientState(gathers[1].body.client_state).attempt, 1);

    // A valid key always counts while the caller is still in the menu (n25);
    // only an old invalid key or timeout can be stale after a new prompt.

    const stale = await handleVoiceWebhook({
      data: {
        id: `evt-live-gather-stale-${Date.now()}`,
        event_type: "call.gather.ended",
        payload: {
          call_control_id: "cc-customer-ivr",
          digits: "",
          status: "timeout",

          client_state: firstGather.body.client_state,
        },
      },
    });
    assert.equal(stale.ignored, true);
    assert.equal(
      calls.filter(
        (item) => item.path === "/v2/calls/cc-customer-ivr/actions/gather_using_speak",
      ).length,
      2,
      "an old-attempt timeout sends no third gather",
    );

    const routed = await handleVoiceWebhook({
      data: {
        id: `evt-live-dtmf-${Date.now()}`,
        event_type: "call.dtmf.received",
        payload: {
          call_control_id: "cc-customer-ivr",
          digit: "1",
          client_state: gathers[1].body.client_state,
        },
      },
    });
    assert.equal(routed.routedBy, "1");
    assert.equal(routed.queueId, "q_intake");

    const call = getEngine().callById(callId);
    assert.equal(call.state, "agent_ringing");
    assert.equal(call.agent_id, "agt_maya");
    const agentDial = realAgent(calls, callId);
    assert.ok(agentDial, "agent dial was sent after DTMF routing");
    assert.equal(agentDial.body.connection_id, "conn-cc-live");
    assert.equal(agentDial.body.from, "+12028675300");
    assert.equal(agentDial.body.to, "+12127654321");
    assert.equal(agentDial.body.webhook_url, "https://app.example.test/api/telnyx/voice/webhook");
    assert.equal(agentDial.body.webhook_url_method, "POST");
    const agentState = decodeClientState(agentDial.body.client_state);
    assert.equal(agentState.role, "agent");
    assert.equal(agentState.sessionId, callId);
    assert.equal(agentState.customerCallControlId, "cc-customer-ivr");
  });
});

test("live bridge creates the conference before hold, unhold, mute, and unmute conference actions", async () => {
  await withLiveApi(async (calls) => {
    const callId = await startLiveBridgedCall(calls, {
      customerControlId: "cc-customer-bridge",
      agentControlId: "cc-agent-bridge",
    });

    const conferenceCreateIndex = calls.findIndex((item) => item.path === "/v2/conferences");
    assert.ok(conferenceCreateIndex >= 0, "conference create was requested");
    assert.equal(calls[conferenceCreateIndex].body.call_control_id, "cc-agent-bridge");
    assert.equal(calls[conferenceCreateIndex].body.name, `aicc-${callId}`);
    const conferenceJoinIndex = calls.findIndex(
      (item) => item.path === "/v2/conferences/conf-live-1/actions/join",
    );
    assert.ok(conferenceCreateIndex < conferenceJoinIndex, "conference is created before the second leg joins");
    assert.equal(calls[conferenceJoinIndex].body.call_control_id, "cc-customer-bridge");
    assert.ok(
      calls[conferenceJoinIndex].body.command_id.startsWith(
        `${calls[conferenceCreateIndex].body.command_id}:join:`,
      ),
      "join uses a per-leg command_id",
    );

    let call = getEngine().callById(callId);
    assert.equal(call.state, "bridged");
    assert.equal(call.conference_id, "conf-live-1");

    await mutate((engine) => engine.hold(callId));
    const holdCall = calls.find((item) => item.path === "/v2/conferences/conf-live-1/actions/hold");
    assert.ok(holdCall, "hold used the conference endpoint");
    assert.deepEqual(holdCall.body, { call_control_ids: ["cc-customer-bridge"] });
    assert.equal(getEngine().callById(callId).state, "held");

    await mutate((engine) => engine.mute(callId, true));
    const muteCall = calls.find((item) => item.path === "/v2/conferences/conf-live-1/actions/mute");
    assert.ok(muteCall, "mute used the conference endpoint");
    assert.deepEqual(muteCall.body, { call_control_ids: ["cc-agent-bridge"] });
    assert.equal(getEngine().callById(callId).muted, true);

    await mutate((engine) => engine.mute(callId, false));
    const unmuteCall = calls.find((item) => item.path === "/v2/conferences/conf-live-1/actions/unmute");
    assert.ok(unmuteCall, "unmute used the conference endpoint");
    assert.deepEqual(unmuteCall.body, { call_control_ids: ["cc-agent-bridge"] });
    assert.equal(getEngine().callById(callId).muted, false);

    await mutate((engine) => engine.unhold(callId));
    const unholdCall = calls.find((item) => item.path === "/v2/conferences/conf-live-1/actions/unhold");
    assert.ok(unholdCall, "unhold used the conference endpoint");
    assert.deepEqual(unholdCall.body, { call_control_ids: ["cc-customer-bridge"] });
    call = getEngine().callById(callId);
    assert.equal(call.state, "bridged");
    assert.equal(calls.filter((item) => item.path === "/v2/conferences").length, 1);
  });
});

test("hold and mute are not shown as confirmed until the Telnyx command succeeds", async () => {
  await withLiveApi(async (calls) => {
    const callId = await startLiveBridgedCall(calls, {
      customerControlId: "cc-customer-confirm",
      agentControlId: "cc-agent-confirm",
    });
    const baseFetch = globalThis.fetch;

    let releaseHold;
    let holdStarted = false;
    const holdGate = new Promise((resolve) => {
      releaseHold = resolve;
    });
    let pendingHold = null;
    globalThis.fetch = async (url, options = {}) => {
      const path = new URL(String(url)).pathname;
      if (path.endsWith("/actions/hold")) {
        holdStarted = true;
        await holdGate;
        return new Response(JSON.stringify({ data: { result: "ok" } }), { status: 200 });
      }
      return baseFetch(url, options);
    };
    try {
      pendingHold = mutate((engine) => engine.hold(callId));
      while (!holdStarted) await new Promise((resolve) => setTimeout(resolve, 5));
      const mid = (await getPublicState()).snapshot.calls.find((call) => call.id === callId);
      assert.equal(mid.state, "bridged");
      assert.equal(mid.held, false);
      assert.equal(mid.control_state.hold, "pending");
      releaseHold();
      await pendingHold;
      pendingHold = null;
      assert.equal(getEngine().callById(callId).state, "held");
      assert.equal(getEngine().callById(callId).held, true);
    } finally {
      releaseHold();
      if (pendingHold) await pendingHold.catch(() => {});
      globalThis.fetch = baseFetch;
    }

    let releaseMute;
    let muteStarted = false;
    const muteGate = new Promise((resolve) => {
      releaseMute = resolve;
    });
    let pendingMute = null;
    globalThis.fetch = async (url, options = {}) => {
      const path = new URL(String(url)).pathname;
      if (path.endsWith("/actions/mute")) {
        muteStarted = true;
        await muteGate;
        return new Response(JSON.stringify({ data: { errors: [{ detail: "simulated failure" }] } }), { status: 500 });
      }
      return baseFetch(url, options);
    };
    try {
      pendingMute = mutate((engine) => engine.mute(callId, true));
      while (!muteStarted) await new Promise((resolve) => setTimeout(resolve, 5));
      const mid = (await getPublicState()).snapshot.calls.find((call) => call.id === callId);
      assert.equal(mid.muted, false);
      assert.equal(mid.control_state.mute, "pending");
      releaseMute();
      await assert.rejects(pendingMute);
      pendingMute = null;
      // Telnyx command retries: a 500 repeats the same command_id immediately,
      // so the attempts finish and the control reads failed without ever
      // confirming the mute.
      const after = getEngine().callById(callId);
      assert.equal(after.muted, false);
      assert.equal(after.control_state.mute, "failed");
    } finally {
      releaseMute();
      if (pendingMute) await pendingMute.catch(() => {});
      globalThis.fetch = baseFetch;
    }
  });
});

test("live customer hangup hangs up the agent leg and ends the call", async () => {
  await withLiveApi(async (calls) => {
    const callId = await startLiveBridgedCall(calls, {
      customerControlId: "cc-customer-hangup",
      agentControlId: "cc-agent-hangup",
    });
    const before = calls.length;
    const result = await handleVoiceWebhook({
      data: {
        id: `evt-live-customer-hangup-${Date.now()}`,
        event_type: "call.hangup",
        payload: {
          call_control_id: "cc-customer-hangup",
          hangup_cause: "normal_clearing",
        },
      },
    });
    assert.equal(result.ok, true);
    const hangupCalls = calls
      .slice(before)
      .filter((item) => item.method === "POST" && item.path.endsWith("/actions/hangup"));
    assert.equal(hangupCalls.length, 1);
    assert.equal(hangupCalls[0].path, "/v2/calls/cc-agent-hangup/actions/hangup");
    const call = getEngine().callById(callId);
    assert.equal(call.state, "ended");
    assert.ok(
      getEngine()
        .snapshot()
        .legs.filter((leg) => leg.work_item_id === callId)
        .every((leg) => leg.state === "ended"),
    );
    assert.equal(getEngine().snapshot().agents.find((agent) => agent.id === "agt_maya").status, "Busy");
  });
});

test("D6: live agent answer waits for press-1 acceptance, and a machine never bridges", async () => {
  await withLiveApi(async (calls) => {
    const queued = await mutate((current) =>
      current.enqueueInbound({
        queue_id: "q_intake",
        caller_number: "+12028675302",
        call_control_id: "cc-customer-d6",
      }),
    );
    await mutate((current) => current.answerQueued("agt_maya", queued.call.id));
    const engine = getEngine();
    const agentDial = realAgent(calls, queued.call.id);
    assert.ok(agentDial, "agent dial was sent");
    assert.equal(agentDial.body.answering_machine_detection, "detect");

    const answered = await handleVoiceWebhook({
      data: {
        id: `evt-d6-answered-${Date.now()}`,
        event_type: "call.answered",
        payload: {
          call_control_id: "cc-agent-d6",
          client_state: encodeClientState({ role: "agent", sessionId: queued.call.id }),
        },
      },
    });
    assert.equal(answered.awaitingAcceptance, true);
    assert.equal(engine.callById(queued.call.id).state, "agent_answered");
    assert.equal(engine.callById(queued.call.id).acceptance_required, true);
    assert.equal(calls.filter((item) => item.path === "/v2/conferences").length, 0);
    const prompt = calls.find(
      (item) =>
        item.path === "/v2/calls/cc-agent-d6/actions/speak" &&
        /press 1/i.test(item.body?.payload || ""),
    );
    assert.ok(prompt, "agent heard the press 1 acceptance prompt");

    const machine = await handleVoiceWebhook({
      data: {
        id: `evt-d6-amd-machine-${Date.now()}`,
        event_type: "call.machine.detection.ended",
        payload: {
          call_control_id: "cc-agent-d6",
          result: "machine",
          client_state: encodeClientState({ role: "agent", sessionId: queued.call.id }),
        },
      },
    });
    assert.equal(machine.accepted, false);
    assert.equal(machine.machineDetected, true);
    assert.equal(engine.callById(queued.call.id).state, "agent_answered");

    // A pressed key on the waiting customer's IVR leg must never accept the
    // answered agent leg, and a customer-leg AMD-looking event must not either.
    const customerDtmf = await handleVoiceWebhook({
      data: {
        id: `evt-d6-customer-dtmf-1-${Date.now()}`,
        event_type: "call.dtmf.received",
        payload: { call_control_id: "cc-customer-d6", digit: "1" },
      },
    });
    assert.notEqual(customerDtmf.accepted, true);
    assert.equal(engine.callById(queued.call.id).state, "agent_answered");
    const customerAmd = await handleVoiceWebhook({
      data: {
        id: `evt-d6-customer-amd-${Date.now()}`,
        event_type: "call.machine.detection.ended",
        payload: { call_control_id: "cc-customer-d6", result: "human" },
      },
    });
    assert.notEqual(customerAmd.accepted, true);
    assert.equal(engine.callById(queued.call.id).state, "agent_answered");
    assert.equal(
      calls.filter((item) => item.path === "/v2/conferences").length,
      0,
      "no bridge before the agent leg accepts",
    );

    await handleVoiceWebhook({
      data: {
        id: `evt-d6-dtmf-2-${Date.now()}`,
        event_type: "call.dtmf.received",
        payload: {
          call_control_id: "cc-agent-d6",
          digit: "2",
          client_state: encodeClientState({ role: "agent", sessionId: queued.call.id }),
        },
      },
    });
    assert.equal(engine.callById(queued.call.id).state, "agent_answered");

    const accepted = await handleVoiceWebhook({
      data: {
        id: `evt-d6-dtmf-1-${Date.now()}`,
        event_type: "call.dtmf.received",
        payload: {
          call_control_id: "cc-agent-d6",
          digit: "1",
          client_state: encodeClientState({ role: "agent", sessionId: queued.call.id }),
        },
      },
    });
    assert.equal(accepted.accepted, true);
    assert.ok(calls.some((item) => item.path === "/v2/conferences"), "bridge conference created after press 1");
    assert.equal(engine.callById(queued.call.id).state, "bridged");
  });
});

test("D6: an acceptance wait that never gets press 1 expires, frees the agent, and requeues the caller", async () => {
  await withLiveApi(async (calls) => {
    const queued = await mutate((current) =>
      current.enqueueInbound({
        queue_id: "q_intake",
        caller_number: "+12028675302",
        call_control_id: "cc-customer-d6-timeout",
      }),
    );
    await mutate((current) => current.answerQueued("agt_maya", queued.call.id));
    const engine = getEngine();
    const answered = await handleVoiceWebhook({
      data: {
        id: `evt-d6-timeout-answered-${Date.now()}`,
        event_type: "call.answered",
        payload: {
          call_control_id: "cc-agent-d6-timeout",
          client_state: encodeClientState({ role: "agent", sessionId: queued.call.id }),
        },
      },
    });
    assert.equal(answered.awaitingAcceptance, true);
    assert.equal(engine.callById(queued.call.id).state, "agent_answered");
    const early = await processQueueTick(Date.now());
    assert.equal(early.expired.length, 0);

    // Age the stored acceptance start instead of ticking with a future clock:
    // the hangup command is created and sent on the real clock, so a future
    // tick makes its expiry deadline already past before the sender runs.
    const records = await readCenterRecords();
    const callKey = `call:${queued.call.id}`;
    await seedCenterRecords({
      [callKey]: {
        ...records[callKey],
        acceptance_started_at: new Date(Date.now() - 31000).toISOString(),
      },
    });
    const tick = await processQueueTick(Date.now());
    assert.equal(tick.expired.length, 1);
    assert.equal(tick.expired[0].reason, "acceptance_timeout");
    assert.ok(
      calls.some((item) => item.path === "/v2/calls/cc-agent-d6-timeout/actions/hangup"),
      "expired agent leg is hung up",
    );
    const call = engine.callById(queued.call.id);
    assert.equal(call.state, "queued");
    assert.equal(call.acceptance_required, false);
    assert.equal(call.acceptance_started_at, null);
    const maya = engine.snapshot().agents.find((agent) => agent.id === "agt_maya");
    assert.equal(maya.status, "Available");
  });
});

test("D6: a verified human AMD result bridges a live agent answer without a keypress", async () => {
  await withLiveApi(async (calls) => {
    const queued = await mutate((current) =>
      current.enqueueInbound({
        queue_id: "q_intake",
        caller_number: "+12028675302",
        call_control_id: "cc-customer-d6b",
      }),
    );
    await mutate((current) => current.answerQueued("agt_maya", queued.call.id));
    const engine = getEngine();
    const answered = await handleVoiceWebhook({
      data: {
        id: `evt-d6b-answered-${Date.now()}`,
        event_type: "call.answered",
        payload: {
          call_control_id: "cc-agent-d6b",
          client_state: encodeClientState({ role: "agent", sessionId: queued.call.id }),
        },
      },
    });
    assert.equal(answered.awaitingAcceptance, true);

    const amd = await handleVoiceWebhook({
      data: {
        id: `evt-d6b-amd-human-${Date.now()}`,
        event_type: "call.machine.detection.ended",
        payload: {
          call_control_id: "cc-agent-d6b",
          result: "human",
          client_state: encodeClientState({ role: "agent", sessionId: queued.call.id }),
        },
      },
    });
    assert.equal(amd.accepted, true);
    assert.ok(calls.some((item) => item.path === "/v2/conferences"), "conference created for human answer");
    assert.equal(engine.callById(queued.call.id).state, "bridged");
  });
});

test("D10: startup reconciliation ends local calls Telnyx no longer reports and frees the agent", async () => {
  await withLiveApi(async () => {
    const queued = await mutate((current) =>
      current.enqueueInbound({
        queue_id: "q_intake",
        caller_label: "Jordan Alvarez",
        caller_number: "+12028675302",
        call_control_id: "cc-customer-d10",
      }),
    );
    await mutate((current) => current.answerQueued("agt_maya", queued.call.id));
    const engine = getEngine();
    assert.equal(getEngine().callById(queued.call.id).state, "agent_ringing");
    assert.equal(
      getEngine().snapshot().agents.find((agent) => agent.id === "agt_maya").status,
      "Busy",
    );

    const baseFetch = globalThis.fetch;
    let active = [];
    globalThis.fetch = async (url, options = {}) => {
      const target = new URL(String(url));
      if (
        (options.method || "GET").toUpperCase() === "GET" &&
        /^\/v2\/calls\/[^/]+$/.test(target.pathname)
      ) {
        const callControlId = decodeURIComponent(target.pathname.split("/").pop());
        if (active.includes(callControlId)) {
          return new Response(
            JSON.stringify({
              data: { call_control_id: callControlId, state: "active", is_alive: true },
            }),
            { status: 200 },
          );
        }
        return new Response(JSON.stringify({ errors: [{ detail: "Call not found" }] }), {
          status: 404,
        });
      }
      return baseFetch(url, options);
    };
    try {
      assert.equal(getEngine().snapshot().settings.connectionId, "conn-cc-live");
      assert.equal(getEngine().snapshot().settings.mode, "live");

      // Telnyx still reports an active leg: keep the call and the agent.
      const snap = getEngine().snapshot();
      const activeLeg = snap.legs.find(
        (leg) =>
          leg.work_item_id === queued.call.id &&
          leg.state !== "ended" &&
          leg.call_control_id,
      );
      assert.ok(activeLeg, "call has an active leg with a control id");
      active = [activeLeg.call_control_id];
      const kept = await reconcileWithTelnyx();
      assert.equal(kept.ok, true);
      assert.deepEqual(kept.reconciled, []);
      assert.equal(getEngine().callById(queued.call.id).state, "agent_ringing");

      // Telnyx no longer reports any leg: end the stale call and free the agent.
      // advance past the shared one-minute leg-ask window so reconcile asks again.
      active = [];
      const reconciled = await reconcileWithTelnyx({ now: Date.now() + 61_000 });
      assert.equal(reconciled.ok, true);
      assert.deepEqual(reconciled.reconciled, [queued.call.id]);
      const finished = await getFinishedStateForViewer({ role: "admin" });
      const ended = finished.calls.find((call) => call.id === queued.call.id);
      assert.ok(ended, "reconciled call was saved to finished history");
      assert.equal(ended.state, "ended");
      assert.equal(ended.failure_reason, "reconciled_missing_at_telnyx");
      assert.ok(ended.reconciled_at);
      assert.equal(
        getEngine().snapshot().agents.find((agent) => agent.id === "agt_maya").status,
        "Available",
      );
      assert.ok(
        finished.legs
          .filter((leg) => leg.work_item_id === queued.call.id)
          .every((leg) => leg.state === "ended"),
      );
    } finally {
      globalThis.fetch = baseFetch;
    }
  });
});
