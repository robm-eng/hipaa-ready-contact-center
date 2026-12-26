import test from "node:test";
import assert from "node:assert/strict";
import {
  JOIN_MS,
  bringEveryoneIn,
  leaveCall,
  onCallerEnded,
  onOfferAnswer,
  onParticipantLost,
  onRelayUserLive,
  openOwnerPart,
  relayWanted,
  sendNow,
  startTransfer,
  onOutsideEvent,
} from "../lib/transfers.mjs";
import { recordingTurnEvent } from "../lib/center/recording.mjs";
import { buildRecord, pickerHelp } from "../components/transfers/record.mjs";
import { transferRouteAction } from "../components/transfers/wire.mjs";

const T0 = Date.parse("2026-12-24T12:00:00.000Z");
const iso = (ms) => new Date(ms).toISOString();
const STAFF = [
  { agentId: "agt_maya", name: "Maya Chen", role: "Intake Coordinator" },
  { agentId: "agt_luis", name: "Luis Ortega", role: "Referral Coordinator" },
];
const presence = (now) => ({
  agt_maya: { state: "Available", ready: true, mic_granted: true, seen_at: iso(now) },
  agt_luis: { state: "Available", ready: true, mic_granted: true, seen_at: iso(now) },
});
const connectedAt = T0 - 120_000;
function baseCall(now = T0) {
  const call = {
    id: "call_jordan", state: "bridged", direction: "inbound", agent_id: "agt_maya",
    queue_id: "line_intake", caller_label: "Jordan Alvarez", caller_number: "+14155550181",
    reason: "New home-health intake", notes: "", previous_calls: 1,
    queue_entered_at: iso(connectedAt - 30_000), connected_at: iso(connectedAt),
    created_at: iso(connectedAt), transfer: null, joining: null, parts: [],
  };
  return openOwnerPart(call, { agentId: "agt_maya", name: "Maya Chen", now: connectedAt });
}
function consult(at = T0) {
  const offered = startTransfer(baseCall(at), STAFF, {
    actorId: "agt_maya", kind: "talk_first",
    target: { kind: "agent", id: "agt_luis", label: "Luis Ortega" },
    presence: presence(at), now: at,
  });
  assert.equal(offered.ok, true);
  const answered = onOfferAnswer(offered.call, {
    agentId: "agt_luis", transferId: offered.call.transfer.id, socketConnected: true, now: at + 100,
  });
  assert.equal(answered.ok, true);
  assert.equal(answered.call.transfer.state, "consulting");
  return answered.call;
}
const bodyOf = (result) => result.commands.find((c) => c.t === "body")?.body;
const partOf = (call, agentId) =>
  [...call.parts].reverse().find((p) => p.agent_id === agentId);

test("bring everyone in: caller comes off hold, all three hear each other, parts and recording match", () => {
  const before = consult(T0);
  before.recording = { status: "paused", hold_paused: true };
  assert.equal(relayWanted(before).hold, true);
  assert.deepEqual(relayWanted(before).consult, ["agt_maya", "agt_luis"]);

  const r = bringEveryoneIn(before, {
    actorId: "agt_maya", transferId: before.transfer.id, now: T0 + 1000,
  });
  assert.equal(r.ok, true);
  const c = r.call;
  assert.equal(c.state, "bridged");
  assert.equal(c.transfer, null);
  assert.equal(c.agent_id, "agt_maya");
  assert.equal(c.joining.agentId, "agt_luis");
  assert.equal(c.joining.name, "Luis Ortega");
  assert.equal(c.joining.role, "brought_in");
  assert.equal(c.joining.started_at, iso(T0 + 1000));
  assert.equal(c.joining.expires_at, iso(T0 + 1000 + JOIN_MS));
  assert.ok(r.events.some((e) => e.type === "transfer.joining" && e.agentId === "agt_luis"));
  const body = bodyOf(r);
  assert.equal(body.hold, false);
  assert.deepEqual(body.talk, ["agt_maya", "agt_luis"]);
  assert.deepEqual(body.consult, []);
  // Caller is audible again, so the recording unholds on this turn.
  const recEvent = recordingTurnEvent(before, c, [], [], "transfer.join", { at: iso(T0 + 1000) });
  assert.equal(recEvent.type, "unhold");
  assert.equal(recEvent.held, false);
  // No part for Luis until the relay confirms he is live.
  assert.equal(partOf(c, "agt_luis"), undefined);
  assert.equal(partOf(c, "agt_maya").ended_at, null);

  const live = onRelayUserLive(c, { userId: "agt_luis", transferId: c.joining.transferId, now: T0 + 2000 });
  assert.equal(live.ok, true);
  assert.equal(live.call.joining, null);
  const luis = partOf(live.call, "agt_luis");
  assert.equal(luis.role, "brought_in");
  assert.equal(luis.name, "Luis Ortega");
  assert.equal(luis.started_at, iso(T0 + 2000));
  assert.equal(luis.ended_at, null);
  const liveBody = relayWanted(live.call);
  assert.equal(liveBody.hold, false);
  assert.deepEqual(liveBody.talk, ["agt_maya", "agt_luis"]);
  assert.deepEqual(liveBody.consult, []);

  const left = leaveCall(live.call, { actorId: "agt_maya", now: T0 + 3000 });
  assert.equal(left.ok, true);
  const maya = partOf(left.call, "agt_maya");
  assert.equal(maya.started_at, iso(connectedAt));
  assert.equal(maya.ended_at, iso(T0 + 3000));
  assert.equal(maya.end_reason, "handed_off");
  assert.equal(maya.preset, "Passed to Luis Ortega");
  const luisNow = partOf(left.call, "agt_luis");
  assert.equal(luisNow.ended_at, null);
  assert.equal(luisNow.became_owner_at, iso(T0 + 3000));
  assert.equal(left.call.agent_id, "agt_luis");
  assert.equal(left.call.state, "bridged");
  assert.deepEqual(relayWanted(left.call).talk, ["agt_luis"]);
  assert.equal(relayWanted(left.call).hold, false);
  assert.ok(left.commands.some((c2) => c2.t === "closeBrowser" && c2.agentId === "agt_maya" && c2.reason === "left"));
  assert.ok(left.commands.some((c2) => c2.t === "startWrapUp" && c2.agentId === "agt_maya" && c2.preset === "Passed to Luis Ortega"));

  const ended = onCallerEnded(left.call, { now: T0 + 4000 });
  assert.equal(ended.ok, true);
  assert.equal(ended.call.state, "ended");
  assert.equal(partOf(ended.call, "agt_maya").ended_at, iso(T0 + 3000));
  assert.equal(partOf(ended.call, "agt_luis").ended_at, iso(T0 + 4000));
  assert.equal(partOf(ended.call, "agt_luis").end_reason, "call_ended");
});

test("bring everyone in: caller hangs up before or after the join confirms", () => {
  const before = consult(T0);
  const joined = bringEveryoneIn(before, { actorId: "agt_maya", transferId: before.transfer.id, now: T0 + 1000 });
  assert.equal(joined.ok, true);
  const ended = onCallerEnded(joined.call, { now: T0 + 1500 });
  assert.equal(ended.ok, true);
  assert.equal(ended.call.state, "ended");
  assert.equal(ended.call.joining, null);
  assert.equal(ended.call.transfer, null);
  assert.equal(partOf(ended.call, "agt_luis"), undefined);
  assert.equal(partOf(ended.call, "agt_maya").ended_at, iso(T0 + 1500));
  assert.equal(partOf(ended.call, "agt_maya").end_reason, "call_ended");
  assert.ok(ended.commands.some((c) => c.t === "closeBrowser" && c.agentId === "agt_luis" && c.reason === "not_live"));
  assert.ok(ended.commands.some((c) => c.t === "hangupCallerLeg"));

  const live = onRelayUserLive(joined.call, { userId: "agt_luis", transferId: joined.call.joining.transferId, now: T0 + 1200 });
  const endedAfter = onCallerEnded(live.call, { now: T0 + 2000 });
  assert.equal(partOf(endedAfter.call, "agt_luis").ended_at, iso(T0 + 2000));
  assert.equal(partOf(endedAfter.call, "agt_luis").end_reason, "call_ended");
  assert.equal(relayWanted(endedAfter.call).end, true);
});

test("bring everyone in: colleague drops before or after the join confirms", () => {
  const before = consult(T0);
  const joining = bringEveryoneIn(before, { actorId: "agt_maya", transferId: before.transfer.id, now: T0 + 1000 });
  const droppedBefore = onParticipantLost(joining.call, { agentId: "agt_luis", now: T0 + 1500 });
  assert.equal(droppedBefore.ok, true);
  assert.equal(droppedBefore.call.joining, null);
  assert.equal(droppedBefore.call.agent_id, "agt_maya");
  assert.equal(droppedBefore.call.state, "bridged");
  assert.equal(partOf(droppedBefore.call, "agt_luis"), undefined);
  assert.equal(partOf(droppedBefore.call, "agt_maya").ended_at, null);
  assert.deepEqual(relayWanted(droppedBefore.call).talk, ["agt_maya"]);
  assert.equal(relayWanted(droppedBefore.call).hold, false);
  assert.ok(droppedBefore.commands.some((c) => c.t === "closeBrowser" && c.agentId === "agt_luis" && c.reason === "not_live"));
  assert.ok(droppedBefore.notices.some((n) => n.to === "agt_maya" && /could not join/.test(n.text)));
  assert.ok(droppedBefore.events.some((e) => e.type === "transfer.join_failed" && e.agentId === "agt_luis"));

  const live = onRelayUserLive(joining.call, { userId: "agt_luis", transferId: joining.call.joining.transferId, now: T0 + 1200 });
  const droppedAfter = onParticipantLost(live.call, { agentId: "agt_luis", now: T0 + 2500 });
  assert.equal(droppedAfter.ok, true);
  const luis = partOf(droppedAfter.call, "agt_luis");
  assert.equal(luis.started_at, iso(T0 + 1200));
  assert.equal(luis.ended_at, iso(T0 + 2500));
  assert.equal(luis.end_reason, "dropped");
  assert.equal(partOf(droppedAfter.call, "agt_maya").ended_at, null);
  assert.deepEqual(relayWanted(droppedAfter.call).talk, ["agt_maya"]);
});

test("bring everyone in: sender leaves before the join confirms, colleague owns on user_live", () => {
  const before = consult(T0);
  before.recording = { status: "on", hold_paused: false };
  const joining = bringEveryoneIn(before, { actorId: "agt_maya", transferId: before.transfer.id, now: T0 + 1000 });
  const left = leaveCall(joining.call, { actorId: "agt_maya", now: T0 + 1200 });
  assert.equal(left.ok, true);
  assert.equal(left.call.agent_id, "agt_luis");
  assert.equal(left.call.state, "bridged");
  assert.equal(left.call.joining.agentId, "agt_luis");
  assert.equal(left.call.joining.role, "owner");
  assert.equal(left.call.joining.became_owner_at, iso(T0 + 1200));
  const maya = partOf(left.call, "agt_maya");
  assert.equal(maya.ended_at, iso(T0 + 1200));
  assert.equal(maya.end_reason, "handed_off");
  assert.equal(maya.preset, "Passed to Luis Ortega");
  assert.equal(partOf(left.call, "agt_luis"), undefined);
  assert.deepEqual(relayWanted(left.call).talk, ["agt_luis"]);
  assert.equal(relayWanted(left.call).hold, false);
  assert.ok(left.events.some((e) => e.type === "owner_changed" && e.owner === "agt_luis" && e.previous === "agt_maya"));
  assert.equal(recordingTurnEvent(joining.call, left.call, [], [], "transfer.leave", { at: iso(T0 + 1200) }), null);

  const live = onRelayUserLive(left.call, { userId: "agt_luis", transferId: left.call.joining.transferId, now: T0 + 2500 });
  assert.equal(live.ok, true);
  assert.equal(live.call.joining, null);
  const luis = partOf(live.call, "agt_luis");
  assert.equal(luis.role, "owner");
  assert.equal(luis.started_at, iso(T0 + 2500));
  assert.equal(luis.became_owner_at, iso(T0 + 1200));
  assert.equal(luis.ended_at, null);
  assert.equal(luis.name, "Luis Ortega");
  assert.equal(partOf(live.call, "agt_maya").ended_at, iso(T0 + 1200));
  assert.equal(leaveCall(live.call, { actorId: "agt_luis", now: T0 + 2600 }).error, "not_ready");
});

test("bring everyone in: two presses at once, wrong actor, send race and outside refusal", () => {
  const before = consult(T0);
  const transferId = before.transfer.id;
  assert.equal(bringEveryoneIn(before, { actorId: "agt_luis", transferId, now: T0 + 500 }).error, "not_owner");
  const first = bringEveryoneIn(before, { actorId: "agt_maya", transferId, now: T0 + 1000 });
  assert.equal(first.ok, true);
  const second = bringEveryoneIn(first.call, { actorId: "agt_maya", transferId, now: T0 + 1000 });
  assert.deepEqual(second, { ok: false, error: "stale" });
  assert.equal(first.call.joining.agentId, "agt_luis");
  assert.equal(first.call.parts.length, 1);
  const sentAfter = sendNow(first.call, { actorId: "agt_maya", transferId, now: T0 + 1001 });
  assert.equal(sentAfter.ok, false);

  const sent = sendNow(before, { actorId: "agt_maya", transferId, now: T0 + 900 });
  assert.equal(sent.ok, true);
  assert.equal(sent.call.agent_id, "agt_luis");
  const afterSend = bringEveryoneIn(sent.call, { actorId: "agt_maya", transferId, now: T0 + 1000 });
  assert.equal(afterSend.ok, false);

  const outsideStarted = startTransfer(baseCall(T0), STAFF, {
    actorId: "agt_maya", kind: "talk_first", target: { kind: "outside", number: "+14155550142" },
    presence: presence(T0), now: T0,
  });
  assert.equal(outsideStarted.ok, true);
  const tr = outsideStarted.call.transfer;
  const answered = onOutsideEvent(outsideStarted.call, { legId: tr.outside_leg_id, event: "answered", now: T0 + 100 });
  const sound = onOutsideEvent(answered.call, { legId: tr.outside_leg_id, event: "first_sound", now: T0 + 200 });
  assert.equal(sound.ok, true);
  assert.equal(sound.call.transfer.state, "consulting");
  assert.equal(bringEveryoneIn(sound.call, {
    actorId: "agt_maya", transferId: sound.call.transfer.id, now: T0 + 1000,
  }).ok, false);
});

test("private talk screen shows Bring <caller first name> in and routes it; picker keeps Send straight after Talk first", () => {
  const before = consult(T0);
  const owner = buildRecord({
    call: before, staff: STAFF, lines: [{ id: "line_intake", name: "General Support", open: true }],
    presence: presence(T0), viewerId: "agt_maya", now: T0 + 2000,
  });
  assert.equal(owner.screen, "private-talk");
  assert.deepEqual(owner.bar.actions, ["mute", "bring_everyone_in", "send", "go_back"]);
  assert.equal(owner.bar.buttons.find((b) => b.name === "bring_everyone_in").label, "Bring Jordan in");
  assert.equal(owner.privateTalk.bringEveryoneLabel, "Bring Jordan in");
  assert.equal(owner.privateTalk.sendLabel, "Send to Luis");
  assert.equal(owner.privateTalk.goBackLabel, "Go back to Jordan");
  const target = buildRecord({
    call: before, staff: STAFF, lines: [], presence: presence(T0), viewerId: "agt_luis", now: T0 + 2000,
  });
  assert.deepEqual(target.bar.actions, ["mute", "leave"]);
  assert.deepEqual(transferRouteAction({ type: "bring_everyone_in" }, before), {
    action: "bringEveryoneIn", transferId: before.transfer.id,
  });
  assert.equal(
    pickerHelp("Jordan"),
    "Talk first puts Jordan on hold so you can speak first. Bring in lets all three of you talk. Send straight hands over when their sound connects.",
  );
  const picker = buildRecord({
    call: baseCall(T0), staff: STAFF, lines: [{ id: "line_intake", name: "General Support", open: true }],
    presence: presence(T0), viewerId: "agt_maya", now: T0,
  });
  assert.equal(picker.screen, "live");
  const screenSource = buildRecord.toString() && pickerHelp("Jordan");
  assert.ok(screenSource.includes("Bring in lets all three of you talk"));
});
