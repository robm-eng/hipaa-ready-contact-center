import test from "node:test";
import assert from "node:assert/strict";
import { encodeClientState } from "../lib/client-state.mjs";
import {
  handleVoiceWebhook,
  handleFaxWebhook,
  getEngine,
  getCallWithLegs,
  mutate,
  submitEvent,
  ensureRuntime,
  resetRuntimeForTests,
} from "./helpers/center-harness.mjs";
import { sql } from "../lib/db.mjs";

test("voice webhook is idempotent and drives outbound answer events", async () => {
  await resetRuntimeForTests();
  await ensureRuntime();
  await sql("delete from webhook_events");
  const started = await mutate((engine) => {
    engine.setAgentStatus("agt_owen", "Available");
    engine.setAgentEndpoint("agt_owen", "pstn", "+14155550104");
    return engine.startOutbound({
      agentId: "agt_owen",
      destination: "+14155550181",
    });
  });

  const answered = {
    data: {
      id: `evt-agent-answered-${Date.now()}`,
      event_type: "call.answered",
      payload: {
        call_control_id: "cc-agent-1",
        direction: "outgoing",
        client_state: encodeClientState({
          role: "agent",
          sessionId: started.call.id,
          customerNumber: "+14155550181",
        }),
      },
    },
  };

  const first = await handleVoiceWebhook(answered);
  const second = await handleVoiceWebhook(answered);
  assert.equal(first.ok, true);
  assert.equal(second.duplicate, true);

  const call = getEngine().snapshot().calls.find((item) => item.id === started.call.id);
  assert.equal(call.state, "customer_dialing");
});

test("inbound call.initiated starts the IVR menu, then DTMF 1 queues the call", async () => {
  await resetRuntimeForTests();
  await ensureRuntime();
  await sql("delete from webhook_events");
  const result = await handleVoiceWebhook({
    data: {
      id: `evt-inbound-${Date.now()}`,
      event_type: "call.initiated",
      payload: {
        call_control_id: "cc-inbound-1",
        direction: "incoming",
        from: "+14155550181",
        to: "+14155550190",
      },
    },
  });
  assert.equal(result.ok, true);
  const engine = getEngine();
  let call = engine.snapshot().calls.find((item) => item.id === result.sessionId);
  assert.equal(call.state, "ivr");
  assert.ok(!call.ivr_prompted);
  assert.equal(call.queue_id, null);
  const answered = await handleVoiceWebhook({
    data: {
      id: `evt-inbound-answered-${Date.now()}`,
      event_type: "call.answered",
      payload: { call_control_id: "cc-inbound-1" },
    },
  });
  assert.equal(answered.ok, true);
  call = engine.snapshot().calls.find((item) => item.id === result.sessionId);
  assert.equal(call.ivr_prompted, true);
  const customer = engine
    .snapshot()
    .legs.find((leg) => leg.work_item_id === call.id && leg.leg_role === "customer");
  assert.equal(customer.call_control_id, "cc-inbound-1");

  const gathered = await handleVoiceWebhook({
    data: {
      id: `evt-gather-${Date.now()}`,
      event_type: "call.gather.ended",
      payload: {
        call_control_id: "cc-inbound-1",
        digits: "1",
        status: "valid",
      },
    },
  });
  assert.equal(gathered.ok, true);
  assert.equal(gathered.routedBy, "1");
  assert.equal(gathered.queueId, "q_intake");
  call = engine.snapshot().calls.find((item) => item.id === result.sessionId);
  assert.equal(call.state, "queued");
  assert.equal(call.queue_id, "q_intake");
});

test("IVR option 4 creates a callback, speaks confirmation, and ends the call", async () => {
  await resetRuntimeForTests();
  await ensureRuntime();
  await sql("delete from webhook_events");
  const started = await handleVoiceWebhook({
    data: {
      id: `evt-inbound-cb-${Date.now()}`,
      event_type: "call.initiated",
      payload: {
        call_control_id: "cc-inbound-cb",
        direction: "incoming",
        from: "+14155550183",
        to: "+14155550190",
      },
    },
  });
  const gathered = await handleVoiceWebhook({
    data: {
      id: `evt-gather-cb-${Date.now()}`,
      event_type: "call.gather.ended",
      payload: { call_control_id: "cc-inbound-cb", digits: "4", status: "valid" },
    },
  });
  assert.equal(gathered.ok, true);
  await submitEvent({
    type: "relay.event",
    callId: started.sessionId,
    event: "say_done",
    reason: "ended",
  });
  const engine = getEngine();
  const ended = await getCallWithLegs(started.sessionId);
  assert.ok(ended);
  const call = ended.call;
  assert.equal(call.state, "ended");
  assert.equal(call.disposition, "Callback requested");
  const callbacks = engine.snapshot().callbacks;
  assert.equal(callbacks.length, 1);
  assert.equal(callbacks[0].phone, "+14155550183");
  assert.equal(callbacks[0].source, "caller_id");
  assert.equal(callbacks[0].status, "pending");
  assert.equal(callbacks[0].id, call.callback_id);
});

test("IVR timeout and empty-digits invalid go straight to the default intake queue", async () => {
  await resetRuntimeForTests();
  await ensureRuntime();
  await sql("delete from webhook_events");
  const started = await handleVoiceWebhook({
    data: {
      id: `evt-inbound-timeout-${Date.now()}`,
      event_type: "call.initiated",
      payload: {
        call_control_id: "cc-inbound-timeout",
        direction: "incoming",
        from: "+14155550182",
        to: "+14155550190",
      },
    },
  });
  // Telnyx ends a silent gather as status "invalid" with empty digits.
  const silent = await handleVoiceWebhook({
    data: {
      id: `evt-gather-timeout-1-${Date.now()}`,
      event_type: "call.gather.ended",
      payload: { call_control_id: "cc-inbound-timeout", digits: "", status: "invalid" },
    },
  });
  assert.equal(silent.retry, false);
  assert.equal(silent.queueId, "q_intake");
  assert.equal(silent.routedBy, "timeout");
  let call = getEngine().snapshot().calls.find((item) => item.id === started.sessionId);
  assert.equal(call.state, "queued");
  assert.equal(call.queue_id, "q_intake");
  assert.equal(call.ivr_choice, "timeout");
});

test("IVR call.dtmf.received routes a valid digit and re-offers an invalid one", async () => {
  await resetRuntimeForTests();
  await ensureRuntime();
  await sql("delete from webhook_events");
  const started = await handleVoiceWebhook({
    data: {
      id: `evt-inbound-dtmf-${Date.now()}`,
      event_type: "call.initiated",
      payload: {
        call_control_id: "cc-inbound-dtmf",
        direction: "incoming",
        from: "+14155550182",
        to: "+14155550190",
      },
    },
  });
  const invalid = await handleVoiceWebhook({
    data: {
      id: `evt-dtmf-invalid-${Date.now()}`,
      event_type: "call.dtmf.received",
      payload: { call_control_id: "cc-inbound-dtmf", digit: "9" },
    },
  });
  assert.equal(invalid.retry, true);
  assert.equal(invalid.queueId, null);
  let call = getEngine().snapshot().calls.find((item) => item.id === started.sessionId);
  assert.equal(call.state, "ivr");
  assert.equal(call.ivr_attempt, 1);

  // An invalid key carrying the old attempt is ignored (a valid key counts).
  const stale = await handleVoiceWebhook({
    data: {
      id: `evt-dtmf-stale-${Date.now()}`,
      event_type: "call.dtmf.received",
      payload: {
        call_control_id: "cc-inbound-dtmf",
        digit: "8",
        client_state: encodeClientState({ role: "ivr", sessionId: started.sessionId, attempt: 0 }),
      },
    },
  });
  assert.equal(stale.ignored, true);

  // A valid key still counts while the caller is in the menu even when it
  // arrives carrying the old attempt number.
  const lateValid = await handleVoiceWebhook({
    data: {
      id: `evt-gather-late-valid-${Date.now()}`,
      event_type: "call.gather.ended",
      payload: {
        call_control_id: "cc-inbound-dtmf",
        digits: "1",
        status: "valid",
        client_state: encodeClientState({ role: "ivr", sessionId: started.sessionId, attempt: 0 }),
      },
    },
  });
  assert.equal(lateValid.routedBy, "1");
  assert.equal(lateValid.queueId, "q_intake");
  call = getEngine().snapshot().calls.find((item) => item.id === started.sessionId);
  assert.equal(call.state, "queued");

  // Fresh call for the direct DTMF referral route.
  const secondStarted = await handleVoiceWebhook({
    data: {
      id: `evt-inbound-dtmf2-${Date.now()}`,
      event_type: "call.initiated",
      payload: {
        call_control_id: "cc-inbound-dtmf2",
        direction: "incoming",
        from: "+14155550182",
        to: "+14155550190",
      },
    },
  });
  const referral = await handleVoiceWebhook({
    data: {
      id: `evt-dtmf-valid-${Date.now()}`,
      event_type: "call.dtmf.received",
      payload: { call_control_id: "cc-inbound-dtmf2", digit: "2" },
    },
  });
  assert.equal(referral.routedBy, "2");
  assert.equal(referral.queueId, "q_referral");
  call = getEngine().snapshot().calls.find((item) => item.id === secondStarted.sessionId);
  assert.equal(call.state, "queued");
  assert.equal(call.queue_id, "q_referral");
});

test("declined agent leg requeues the waiting caller and ignores stale leg events", async () => {
  await resetRuntimeForTests();
  await ensureRuntime();
  await sql("delete from webhook_events");
  await mutate((engine) =>
    engine.updateSettings({ autoRing: true, connectionId: "cc-conn", fromNumber: "+12028675300" }),
  );
  const engine = getEngine();
  const started = await handleVoiceWebhook({
    data: {
      id: `evt-inbound-decline-${Date.now()}`,
      event_type: "call.initiated",
      payload: {
        call_control_id: "cc-decline-customer",
        direction: "incoming",
        from: "+14155550181",
        to: "+14155550190",
      },
    },
  });
  const routed = await handleVoiceWebhook({
    data: {
      id: `evt-gather-decline-${Date.now()}`,
      event_type: "call.gather.ended",
      payload: { call_control_id: "cc-decline-customer", digits: "1", status: "valid" },
    },
  });
  assert.equal(routed.queueId, "q_intake");
  let call = engine.snapshot().calls.find((item) => item.id === started.sessionId);
  assert.equal(call.state, "agent_ringing");
  assert.equal(call.agent_id, "agt_maya");

  await handleVoiceWebhook({
    data: {
      id: `evt-agent-init-${Date.now()}`,
      event_type: "call.initiated",
      payload: {
        call_control_id: "cc-decline-agent-1",
        direction: "outgoing",
        client_state: encodeClientState({ role: "agent", sessionId: call.id }),
      },
    },
  });
  await handleVoiceWebhook({
    data: {
      id: `evt-agent-hangup-${Date.now()}`,
      event_type: "call.hangup",
      payload: {
        call_control_id: "cc-decline-agent-1",
        hangup_cause: "call_rejected",
      },
    },
  });
  call = engine.snapshot().calls.find((item) => item.id === started.sessionId);
  assert.equal(call.state, "agent_ringing");
  assert.equal(call.agent_id, "agt_luis");
  assert.equal(engine.snapshot().callbacks.length, 0);

  const stale = await handleVoiceWebhook({
    data: {
      id: `evt-agent-stale-${Date.now()}`,
      event_type: "call.hangup",
      payload: { call_control_id: "cc-decline-agent-1", hangup_cause: "normal_clearing" },
    },
  });
  assert.equal(stale.ok, true);
  call = engine.snapshot().calls.find((item) => item.id === started.sessionId);
  assert.equal(call.state, "agent_ringing");
  assert.equal(call.agent_id, "agt_luis");
});

test("agent call.hangup failure cause requeues the waiting caller", async () => {
  await resetRuntimeForTests();
  await ensureRuntime();
  await sql("delete from webhook_events");
  await mutate((engine) =>
    engine.updateSettings({ autoRing: true, connectionId: "cc-conn", fromNumber: "+12028675300" }),
  );
  const engine = getEngine();
  const started = await handleVoiceWebhook({
    data: {
      id: `evt-inbound-failed-${Date.now()}`,
      event_type: "call.initiated",
      payload: {
        call_control_id: "cc-failed-customer",
        direction: "incoming",
        from: "+14155550181",
        to: "+14155550190",
      },
    },
  });
  await handleVoiceWebhook({
    data: {
      id: `evt-gather-failed-${Date.now()}`,
      event_type: "call.gather.ended",
      payload: { call_control_id: "cc-failed-customer", digits: "1", status: "valid" },
    },
  });
  let call = engine.snapshot().calls.find((item) => item.id === started.sessionId);
  await handleVoiceWebhook({
    data: {
      id: `evt-agent-failed-init-${Date.now()}`,
      event_type: "call.initiated",
      payload: {
        call_control_id: "cc-failed-agent-1",
        direction: "outgoing",
        client_state: encodeClientState({ role: "agent", sessionId: call.id }),
      },
    },
  });
  await handleVoiceWebhook({
    data: {
      id: `evt-agent-failed-${Date.now()}`,
      event_type: "call.hangup",
      payload: {
        call_control_id: "cc-failed-agent-1",
        hangup_cause: "timeout",
      },
    },
  });
  call = engine.snapshot().calls.find((item) => item.id === started.sessionId);
  assert.equal(call.state, "agent_ringing");
  assert.equal(call.agent_id, "agt_luis");
});

test("failed callback attempt returns the callback to pending", async () => {
  await resetRuntimeForTests();
  await ensureRuntime();
  await sql("delete from webhook_events");
  const engine = getEngine();
  const created = await submitEvent({
    type: "callbacks:create",
    phone: "+14155550181",
    name: "Jordan Alvarez",
    reason: "Callback test",
    lineId: "q_intake",
  });
  const callbackId = created.callback.id;
  const started = await submitEvent({
    type: "callbacks:claim",
    callbackId,
    agentId: "agt_maya",
  });
  const startedCall = started.state.snapshot.calls.find(
    (item) => item.callback_id === callbackId,
  );
  assert.equal(engine.snapshot().callbacks[0].status, "calling");

  await handleVoiceWebhook({
    data: {
      id: `evt-cb-failed-${Date.now()}`,
      event_type: "call.hangup",
      payload: {
        call_control_id: "unknown-leg",
        hangup_cause: "call_rejected",
        client_state: encodeClientState({ role: "agent", sessionId: startedCall.id }),
      },
    },
  });
  const callback = engine.snapshot().callbacks[0];
  assert.equal(callback.status, "pending");
  assert.equal(callback.call_id, null);
  assert.equal(callback.last_error, "call_rejected");
  const call = (await getCallWithLegs(startedCall.id))?.call;
  assert.equal(call.state, "ended");
  const maya = engine.snapshot().agents.find((agent) => agent.id === "agt_maya");
  assert.equal(maya.status, "Available");
});

test("fax webhook stores a received referral and ignores a duplicate event", async () => {
  await resetRuntimeForTests();
  await ensureRuntime();
  await sql("delete from webhook_events");
  const stamp = Date.now();
  const event = {
    data: {
      id: `evt-fax-${stamp}`,
      event_type: "fax.received",
      payload: {
        fax_id: `fax-live-${stamp}`,
        from: "+14155550171",
        to: "+14155550190",
        page_count: 2,
      },
    },
  };
  const first = await handleFaxWebhook(event, { fetchMedia: false });
  const second = await handleFaxWebhook(event, { fetchMedia: false });
  assert.equal(first.ok, true);
  assert.equal(second.duplicate, true);
  const rows = await sql("select status, email_transit, media_ciphertext from referral_faxes where fax_id = $1", [`fax-live-${stamp}`]);
  assert.equal(rows[0].status, "received");
  assert.equal(rows[0].email_transit, false);
  assert.ok(rows[0].media_ciphertext);
});

test("fax.queued and fax.failed update inbox status", async () => {
  await resetRuntimeForTests();
  await ensureRuntime();
  await sql("delete from webhook_events");
  const faxId = `fax-live-fail-${Date.now()}`;
  await handleFaxWebhook({
    data: {
      id: `evt-fax-queued-${faxId}`,
      event_type: "fax.queued",
      payload: { fax_id: faxId, from: "+14155550172", to: "+14155550190" },
    },
  });
  await handleFaxWebhook({
    data: {
      id: `evt-fax-failed-${faxId}`,
      event_type: "fax.failed",
      payload: { fax_id: faxId, from: "+14155550172", to: "+14155550190", failure_reason: "user_busy" },
    },
  });
  const rows = await sql("select status, failure_reason from referral_faxes where fax_id = $1", [faxId]);
  assert.equal(rows[0].status, "failed");
  assert.equal(rows[0].failure_reason, "user_busy");
});
