import test from "node:test";
import assert from "node:assert/strict";
import {
  ensureRuntime,
  resetRuntimeForTests,
  mutate,
  getPublicState,
  getFinishedStateForViewer,
  injectDemoFax,
  readFaxMedia,
} from "./helpers/center-harness.mjs";
import { routeToLine } from "./helpers/offer.mjs";

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

test("demo mode works with no secrets: inbound call reaches bridged, hold, mute, unmute, unhold, hangup", async () => {
  await resetRuntimeForTests();
  await ensureRuntime();
  const state = await getPublicState();
  assert.equal(state.mode, "demo");
  assert.equal(state.liveReady, false);

  const queued = await mutate((engine) =>
    engine.enqueueInbound({
      queue_id: "q_intake",
      caller_label: "Jordan Alvarez",
      caller_number: "+14155550181",
      reason: "Demo inbound call",
    }),
  );
  const waiting = queued.state.snapshot.calls.find((call) => call.state === "queued");
  assert.ok(waiting, "inbound call is queued");

  await mutate((engine) => engine.answerQueued("agt_maya", waiting.id));
  await sleep(1300);
  let snapshot = (await getPublicState()).snapshot;
  assert.equal(snapshot.calls.find((call) => call.id === waiting.id).state, "bridged");
  const legs = snapshot.legs.filter((leg) => leg.work_item_id === waiting.id);
  assert.ok(legs.some((leg) => leg.leg_role === "agent" && leg.state === "bridged"));
  assert.ok(legs.some((leg) => leg.leg_role === "customer" && leg.state === "bridged"));

  await mutate((engine) => engine.hold(waiting.id));
  assert.equal((await getPublicState()).snapshot.calls.find((call) => call.id === waiting.id).state, "held");
  await mutate((engine) => engine.mute(waiting.id, true));
  assert.equal((await getPublicState()).snapshot.calls.find((call) => call.id === waiting.id).muted, true);
  await mutate((engine) => engine.mute(waiting.id, false));
  await mutate((engine) => engine.unhold(waiting.id));
  await mutate((engine) => engine.hangup(waiting.id));
  snapshot = (await getPublicState()).snapshot;
  assert.equal(snapshot.calls.find((call) => call.id === waiting.id).state, "ended");
});

test("demo mode works with no secrets: outbound click-to-call reaches bridged, hold, mute, hangup", async () => {
  await resetRuntimeForTests();
  await ensureRuntime();
  const started = await mutate((engine) =>
    engine.startOutbound({
      agentId: "agt_maya",
      destination: "+14155550182",
      callerLabel: "Riley Nguyen",
    }),
  );
  const callId = started.state.snapshot.calls.find((call) => call.state !== "ended").id;
  await sleep(2100);
  let snapshot = (await getPublicState()).snapshot;
  assert.equal(snapshot.calls.find((call) => call.id === callId).state, "bridged");

  await mutate((engine) => engine.hold(callId));
  assert.equal((await getPublicState()).snapshot.calls.find((call) => call.id === callId).state, "held");
  await mutate((engine) => engine.mute(callId, true));
  assert.equal((await getPublicState()).snapshot.calls.find((call) => call.id === callId).muted, true);
  await mutate((engine) => engine.unhold(callId));
  await mutate((engine) => engine.hangup(callId));
  await mutate((engine) => engine.dispose(callId, "Completed", "Demo wrap-up"));
  snapshot = (await getPublicState()).snapshot;
  assert.equal(snapshot.calls.some((call) => call.id === callId), false);
  assert.equal(snapshot.agents.find((agent) => agent.id === "agt_maya").status, "Available");
  const finished = await getFinishedStateForViewer({ role: "admin" });
  assert.equal(finished.calls.find((call) => call.id === callId).state, "ended");
});

test("hangup clears a waiting call and a just-answered call without the demo timer reviving it", async () => {
  await resetRuntimeForTests();
  await ensureRuntime();
  const waiting = await mutate((engine) =>
    engine.enqueueInbound({
      queue_id: "q_intake",
      caller_label: "Jordan Alvarez",
      caller_number: "+14155550181",
      reason: "Demo inbound call",
    }),
  );
  const waitingId = waiting.state.snapshot.calls.find((call) => call.state === "queued").id;
  await mutate((engine) => engine.hangup(waitingId));
  let snapshot = (await getPublicState()).snapshot;
  assert.equal(snapshot.calls.some((call) => call.id === waitingId), false);
  let finished = await getFinishedStateForViewer({ role: "admin" });
  assert.equal(finished.calls.find((call) => call.id === waitingId).state, "ended");

  const answered = await mutate((engine) =>
    engine.enqueueInbound({
      queue_id: "q_intake",
      caller_label: "Sam Brooks",
      caller_number: "+14155550183",
      reason: "Demo inbound call",
    }),
  );
  const answeredId = answered.state.snapshot.calls.find((call) => call.state === "queued").id;
  await mutate((engine) => engine.answerQueued("agt_maya", answeredId));
  await mutate((engine) => engine.hangup(answeredId));
  await sleep(2000);
  snapshot = (await getPublicState()).snapshot;
  assert.equal(snapshot.calls.some((call) => call.id === answeredId), false);
  assert.equal(snapshot.agents.find((agent) => agent.id === "agt_maya").status, "Available");
  finished = await getFinishedStateForViewer({ role: "admin" });
  assert.equal(finished.calls.find((call) => call.id === answeredId).state, "ended");
});

test("referral fax inbox opens an inbound demo fax with no email transit", async () => {
  await resetRuntimeForTests();
  await ensureRuntime();
  await injectDemoFax();
  const state = await getPublicState();
  const received = state.faxes.find((fax) => fax.status === "received" && fax.has_media);
  assert.ok(received, "demo inbox has a received fax with media");
  assert.equal(received.email_transit, false);
  const media = await readFaxMedia(received.id);
  assert.match(Buffer.from(media.bytes).toString("utf8"), /SAMPLE DOCUMENT/);
});

test("demo seed roster lists every fictional agent, clinician, queue, and sample contact with matching IVR routing", async () => {
  await resetRuntimeForTests();
  await ensureRuntime();
  const state = await getPublicState();
  const snapshot = state.snapshot;
  assert.deepEqual(
    snapshot.agents.map((agent) => agent.id).sort(),
    ["agt_luis", "agt_maya", "agt_owen", "agt_priya", "clin_dana", "clin_elena", "clin_marcus"],
  );
  assert.deepEqual(
    snapshot.queues.map((queue) => queue.id).sort(),
    ["q_intake", "q_referral", "q_triage"],
  );
  assert.deepEqual(
    snapshot.contacts.map((contact) => contact.id).sort(),
    ["ctc_alvarez", "ctc_brooks", "ctc_nguyen"],
  );
  for (const contact of snapshot.contacts) {
    assert.match(contact.number, /^\+1415555018[123]$/);
  }

  const engine = (await import("../lib/call-engine.mjs")).createCallEngine();
  const cases = [
    { id: "ctc_alvarez", number: "+14155550181", label: "Jordan Alvarez", digit: "1", queue: "q_intake" },
    { id: "ctc_nguyen", number: "+14155550182", label: "Riley Nguyen", digit: "2", queue: "q_referral" },
    { id: "ctc_brooks", number: "+14155550183", label: "Sam Brooks", digit: "3", queue: "q_triage" },
  ];
  for (const item of cases) {
    const started = engine.startInboundIvr({
      caller_number: item.number,
      destination_number: "+12028675300",
    });
    assert.equal(started.call.contact_id, item.id);
    assert.equal(started.call.caller_label, item.label);
    const routed = engine.routeIvr(started.call.id, item.digit);
    assert.equal(routed.queue.id, item.queue);
    routeToLine(engine, started.call.id, routed.queueId, Date.now());
    assert.equal(engine.callById(started.call.id).state, "queued");
    assert.equal(engine.callById(started.call.id).queue_id, item.queue);
  }

  const queued = engine.enqueueInbound({ caller_number: "+14155550182" });
  assert.equal(queued.call.contact_id, "ctc_nguyen");
  assert.equal(queued.call.queue_id, "q_referral");
  assert.equal(queued.call.caller_label, "Riley Nguyen");
});
