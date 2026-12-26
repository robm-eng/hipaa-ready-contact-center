import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import {
  openOwnerPart,
  onOutsideEvent,
  onRelayUserLive,
} from "../lib/transfers.mjs";
import {
  buildRecord,
  LIVE_HINT,
  VOICEMAIL_WARNING,
  WRAP_DRAFT_HINT,
  outsideTalkFirstNote,
  pickerHelp,
} from "../components/transfers/record.mjs";
import { OUTCOMES } from "../components/workspace/model.mjs";
import { runAction } from "./helpers/transfer-fixtures.mjs";

const T0 = Date.parse("2026-12-24T12:00:00.000Z");
const iso = (ms) => new Date(ms).toISOString();
const STAFF = [
  { agentId: "agt_maya", name: "Maya Chen", role: "Intake Coordinator" },
  { agentId: "agt_luis", name: "Luis Ortega", role: "Referral Coordinator" },
  { agentId: "agt_priya", name: "Priya Shah", role: "Triage Nurse" },
  { agentId: "agt_owen", name: "Owen Blake", role: "Intake Coordinator" },
];
const LINES = [
  { id: "line_nurse", name: "Tier 2 Triage", open: true },
  { id: "line_intake", name: "General Support", open: true },
];
function presence(now) {
  return {
    agt_maya: { state: "Available", ready: true, mic_granted: true, seen_at: iso(now) },
    agt_luis: { state: "Available", ready: true, mic_granted: true, seen_at: iso(now) },
    agt_priya: { state: "Available", ready: true, mic_granted: true, seen_at: iso(now) },
    agt_owen: { state: "Away", ready: true, mic_granted: true, seen_at: iso(now) },
  };
}
function baseCall(now = T0, { connectedAt = now - 133_000, waitingSince = now - 41_000 } = {}) {
  const call = {
    id: "call_jordan",
    state: "bridged",
    direction: "inbound",
    agent_id: "agt_maya",
    queue_id: "line_intake",
    caller_label: "Jordan Alvarez",
    caller_number: "+14155550181",
    reason: "New home-health intake after hospital discharge",
    notes: "Prefers morning visits. Referral packet from Riverside Medical Center.",
    notes_saved_at: iso(now - 60_000),
    previous_calls: 4,
    queue_entered_at: iso(waitingSince),
    connected_at: iso(connectedAt),
    created_at: iso(connectedAt),
    disposition: null,
    transfer: null,
    joining: null,
    parts: [],
  };
  return openOwnerPart(call, { agentId: "agt_maya", name: "Maya Chen", now: connectedAt });
}
function ctx(viewerId, now = T0) {
  return { viewerId, now, presence: presence(now), lines: LINES };
}
function act(call, viewerId, action, now = T0) {
  return runAction(call, STAFF, ctx(viewerId, now), action);
}
function rec(call, viewerId, now = T0, extra = {}) {
  return buildRecord({
    call,
    staff: STAFF,
    lines: LINES,
    presence: presence(now),
    viewerId,
    now,
    ...extra,
  });
}
function offerCall(kind = "talk_first", at = T0) {
  const r = act(baseCall(at), "agt_maya", {
    type: "start_transfer",
    kind,
    target: { kind: "agent", id: "agt_luis" },
  }, at);
  assert.equal(r.ok, true);
  return r.call;
}
function consultCall(at = T0) {
  const offered = offerCall("talk_first", at);
  const r = act(offered, "agt_luis", { type: "answer" }, at);
  assert.equal(r.ok, true);
  assert.equal(r.call.transfer.state, "consulting");
  return r.call;
}
function handoverGateCall(at = T0) {
  const consulted = consultCall(at);
  const r = act(consulted, "agt_maya", { type: "send" }, at);
  assert.equal(r.ok, true);
  assert.equal(r.call.agent_id, "agt_luis");
  return r.call;
}

test("dead transfer preview and unused callback action code is gone", () => {
  const eventsSource = readFileSync(
    new URL("../components/transfers/events.mjs", import.meta.url),
    "utf8",
  );
  assert.doesNotMatch(eventsSource, /\brunTransferAction\b|\brunTransferEvent\b/);
  const recordSource = readFileSync(
    new URL("../components/transfers/record.mjs", import.meta.url),
    "utf8",
  );
  assert.doesNotMatch(recordSource, /\bSTANDARD_OUTCOMES\b/);
  for (const removed of [
    "../components/transfers/TransfersPreview.jsx",
    "../components/transfers/scenes.mjs",
    "../app/transfers-preview/page.jsx",
  ]) {
    assert.equal(existsSync(new URL(removed, import.meta.url)), false, `${removed} is gone`);
  }
  for (const file of [
    "../app/api/callbacks/route.js",
    "../lib/center/press.mjs",
    "../lib/center/people.mjs",
    "../lib/center/calls.mjs",
    "../lib/center/lines.mjs",
  ]) {
    const source = readFileSync(new URL(file, import.meta.url), "utf8");
    assert.doesNotMatch(source, /create_from_call/, `${file} has no create_from_call`);
  }
});

test("live owner record exposes the picker, canonical caller card and bar", () => {
  const call = baseCall();
  const r = rec(call, "agt_maya");
  assert.equal(r.screen, "live");
  assert.equal(r.role, "owner");
  assert.equal(r.viewer.name, "Maya Chen");
  assert.equal(r.viewer.job, "Intake Coordinator");
  assert.deepEqual(r.bar, {
    ...r.bar,
    tone: "live",
    state: "Connected",
    hint: "",
    hero: true,
    big: true,
    actions: ["mute", "hold", "keypad", "transfer", "hangup"],
  });
  assert.equal(r.bar.timeStart, iso(T0 - 133_000));
  assert.equal(r.bar.who.name, "Jordan Alvarez");
  assert.equal(r.bar.who.sub, "General Support");
  assert.equal(r.caller.firstName, "Jordan");
  assert.equal(r.caller.phone, "+1 (415) 555-0181");
  assert.equal(r.caller.previousCalls, 4);
  assert.equal(r.caller.direction, "Inbound");
  assert.equal(r.notesReadOnly, false);
  assert.deepEqual(r.big, [
    { label: "Phone", value: "+1 (415) 555-0181" },
    { label: "Line", value: "General Support" },
    { label: "Direction", value: "Inbound" },
    { label: "Previous calls", value: "4" },
  ]);

  const kinds = r.picker.rows.map((x) => x.kind);
  assert.ok(!r.picker.rows.some((x) => x.name === "Maya Chen"));
  assert.deepEqual(
    r.picker.rows.map((x) => [x.name, x.info, x.status, x.blocked]),
    [
      ["Luis Ortega", "Referral Coordinator", "Available", false],
      ["Priya Shah", "Triage Nurse", "Available", false],
      ["Owen Blake", "Intake Coordinator", "Away", true],
      ["Tier 2 Triage", "Line", "Open", false],
      ["General Support", "Line", "Open", false],
      ["Call an outside number", "Starts with Talk first", "", false],
    ],
  );
  assert.deepEqual(kinds, ["agent", "agent", "agent", "line", "line", "outside"]);
  assert.equal(r.picker.help, pickerHelp("Jordan"));
  assert.equal(r.picker.help, "Talk first puts Jordan on hold so you can speak first. Bring in lets all three of you talk. Send straight hands over when their sound connects.");
  assert.equal(r.outsideForm.warning, VOICEMAIL_WARNING);
  assert.equal(VOICEMAIL_WARNING, "Voicemail may answer. Talk first if you need a person.");
  assert.equal(r.outsideForm.note, outsideTalkFirstNote("Jordan"));
  assert.equal(r.outsideForm.note, "Talk first lets you speak privately before Jordan hears them.");
  assert.equal(r.asideTitle, "On this call");
  assert.deepEqual(
    r.participants.map((p) => [p.name, p.detail]),
    [["Jordan Alvarez", "Caller"], ["Maya Chen", "You"]],
  );

  const open = rec(call, "agt_maya", T0, { panel: "transfer" });
  assert.equal(open.screen, "live");
  assert.equal(open.bar.hero, false);
  assert.equal(open.bar.big, false);
  const outsideOpen = rec(call, "agt_maya", T0, { panel: "outside" });
  assert.equal(outsideOpen.bar.hero, false);
  assert.equal(outsideOpen.bar.big, false);
});

test("colleague offer record shows who is calling, why and the notes so far", () => {
  const base = baseCall(T0, { waitingSince: T0 + 4000 - 41_000 });
  const offered = act(base, "agt_maya", {
    type: "start_transfer", kind: "talk_first", target: { kind: "agent", id: "agt_luis" },
  }, T0);
  const call = offered.call;
  const r = rec(call, "agt_luis", T0 + 4000);
  assert.equal(r.screen, "offer");
  assert.equal(r.role, "target");
  assert.equal(r.bar.tone, "ringing");
  assert.equal(r.bar.state, "Transfer from Maya Chen");
  assert.equal(r.bar.hint, "");
  assert.equal(r.bar.hero, true);
  assert.equal(r.bar.big, true);
  assert.deepEqual(r.bar.actions, ["answer", "decline"]);
  assert.equal(r.bar.timeStart, iso(T0));
  assert.equal(r.offer.title, "Why Maya is sending Jordan");
  assert.equal(r.offer.notesLabel, "Notes so far");
  assert.equal(r.asideTitle, "Before you answer");
  assert.equal(r.notesReadOnly, true);
  assert.deepEqual(
    r.participants.map((p) => [p.name, p.detail]),
    [
      ["Jordan Alvarez", "Caller, waited 00:41"],
      ["Maya Chen", "Sending, Intake Coordinator"],
      ["Luis Ortega", "You, Referral Coordinator"],
    ],
  );

  const bring = act(baseCall(), "agt_maya", { type: "bring_in", agentId: "agt_luis" });
  const br = rec(bring.call, "agt_luis", T0 + 4000);
  assert.equal(br.screen, "offer");
  assert.equal(br.bar.state, "Bring in from Maya Chen");
  assert.equal(br.offer.title, "Why Maya is bringing you in");
  assert.equal(br.participants[1].detail, "Asking, Intake Coordinator");
});

test("private talk record differs for the owner and the colleague", () => {
  const call = consultCall(T0);
  const owner = rec(call, "agt_maya", T0 + 9000);
  assert.equal(owner.screen, "private-talk");
  assert.equal(owner.role, "owner");
  assert.equal(owner.bar.tone, "held");
  assert.equal(owner.bar.state, "Private talk with Luis Ortega");
  assert.equal(owner.bar.hint, "Jordan can’t hear you");
  assert.equal(owner.bar.hero, true);
  assert.equal(owner.bar.big, true);
  assert.equal(owner.bar.timeStart, iso(T0));
  assert.deepEqual(owner.bar.actions, ["mute", "bring_everyone_in", "send", "go_back"]);
  assert.equal(owner.bar.buttons.find((b) => b.name === "bring_everyone_in").label, "Bring Jordan in");
  assert.equal(owner.privateTalk.bringEveryoneLabel, "Bring Jordan in");
  assert.equal(owner.privateTalk.sendLabel, "Send to Luis");
  assert.equal(owner.privateTalk.goBackLabel, "Go back to Jordan");
  assert.equal(owner.notesReadOnly, false);
  assert.deepEqual(
    owner.participants.map((p) => [p.name, p.detail]),
    [
      ["Jordan Alvarez", "On hold"],
      ["Luis Ortega", "Talking privately"],
      ["Maya Chen", "You"],
    ],
  );

  const target = rec(call, "agt_luis", T0 + 9000);
  assert.equal(target.screen, "private-talk");
  assert.equal(target.role, "target");
  assert.equal(target.bar.state, "Private talk with Maya Chen");
  assert.deepEqual(target.bar.actions, ["mute", "leave"]);
  assert.equal(target.privateTalk.isOwner, false);
  assert.equal(target.notesReadOnly, true);
  assert.equal(target.offer.title, "Why Maya is sending Jordan");
  assert.deepEqual(
    target.participants.map((p) => [p.name, p.detail]),
    [
      ["Jordan Alvarez", "On hold"],
      ["Maya Chen", "Talking privately"],
      ["Luis Ortega", "You"],
    ],
  );
});

test("gate and live records say what v4 reports", () => {
  const call = handoverGateCall(T0);
  const connecting = rec(call, "agt_luis", T0 + 500);
  assert.equal(connecting.screen, "gate");
  assert.equal(connecting.bar.hint, "Connecting you to Jordan");

  const reportedGate = rec(call, "agt_luis", T0 + 500, {
    phone: { gateMessage: LIVE_HINT, screenMessage: LIVE_HINT, gateV: 4 },
  });
  assert.equal(reportedGate.screen, "gate");
  assert.equal(reportedGate.bar.hint, LIVE_HINT);
  assert.deepEqual(reportedGate.bar.actions, ["mute", "hold", "keypad", "transfer", "hangup"]);
  assert.deepEqual(reportedGate.gate, {
    v: 4,
    userId: "agt_luis",
    transferId: call.transfer.id,
  });

  const reportedByArg = rec(call, "agt_luis", T0 + 500, { gateMessage: LIVE_HINT });
  assert.equal(reportedByArg.bar.hint, LIVE_HINT);

  const baseLive = rec(baseCall(), "agt_maya", T0);
  assert.equal(baseLive.screen, "live");
  assert.equal(baseLive.bar.hint, "");
  const reportedLive = rec(baseCall(), "agt_maya", T0, {
    phone: { screenMessage: LIVE_HINT, gateMessage: "" },
  });
  assert.equal(reportedLive.bar.hint, LIVE_HINT);

  const confirmed = act(call, "agt_luis", { type: "confirm_live" }, T0);
  const live = rec(confirmed.call, "agt_luis", T0 + 9000, {
    screenMessage: LIVE_HINT,
  });
  assert.equal(live.screen, "live");
  assert.equal(live.bar.hint, LIVE_HINT);
});

test("gate record says connecting, then live says live with the caller", () => {
  const call = handoverGateCall(T0);
  const gated = rec(call, "agt_luis", T0 + 500);
  assert.equal(gated.screen, "gate");
  assert.equal(gated.role, "owner");
  assert.equal(gated.bar.tone, "live");
  assert.equal(gated.bar.state, "Connected");
  assert.equal(gated.bar.hint, "Connecting you to Jordan");
  assert.equal(LIVE_HINT, "You are live with the caller");
  assert.equal(gated.bar.hero, true);
  assert.equal(gated.bar.big, true);
  assert.deepEqual(gated.bar.actions, ["mute", "hold", "keypad", "transfer", "hangup"]);
  assert.deepEqual(gated.gate, {
    v: 1,
    userId: "agt_luis",
    transferId: call.transfer.id,
  });

  const sender = rec(call, "agt_maya", T0 + 500);
  assert.equal(sender.screen, "waiting");
  assert.equal(sender.role, "sender");
  assert.equal(sender.wait.kind, "handover");
  assert.equal(sender.wait.state, "Handing over to Luis Ortega");

  const confirmed = act(call, "agt_luis", { type: "confirm_live" }, T0);
  const live = rec(confirmed.call, "agt_luis", T0 + 9000);
  assert.equal(live.screen, "live");
  assert.equal(live.role, "owner");
  assert.equal(live.bar.hint, LIVE_HINT);
  assert.equal(live.bar.timeStart, iso(T0));
  assert.deepEqual(
    live.participants.map((p) => [p.name, p.detail]),
    [
      ["Jordan Alvarez", "Caller"],
      ["Luis Ortega", "You, owner"],
      ["Maya Chen", "Handed over at 02:13"],
    ],
  );

  const maya = rec(confirmed.call, "agt_maya", T0 + 4000);
  assert.equal(maya.screen, "wrap-up");
  assert.equal(maya.bar.tone, "wrap");
  assert.equal(maya.bar.state, "Wrap-up");
  assert.equal(maya.bar.hint, "Passed to Luis Ortega · ready to save");
  assert.equal(maya.bar.hero, true);
  assert.equal(maya.bar.big, false);
  assert.equal(maya.bar.who.sub, "Handed to Luis Ortega");
  assert.equal(maya.bar.timeStart, iso(T0));
  assert.equal(maya.wrap.preset, "Passed to Luis Ortega");
  assert.equal(maya.wrap.selected, "Passed to Luis Ortega");
  assert.equal(maya.wrap.draftHint, WRAP_DRAFT_HINT);
  assert.equal(maya.wrap.draftHint, "Saved as you type. Leave out sensitive details.");
  assert.deepEqual(maya.wrap.options, ["Passed to Luis Ortega", ...OUTCOMES]);
  assert.deepEqual(OUTCOMES, [
    "Resolved",
    "Follow-up needed",
    "Callback scheduled",
    "Transferred",
    "Unwanted call",
    "No answer",
  ]);
  assert.deepEqual(maya.bar.actions, []);
  assert.deepEqual(
    maya.participants.map((p) => [p.name, p.detail]),
    [
      ["Jordan Alvarez", "Caller, with Luis Ortega"],
      ["Maya Chen", "You, part ended 02:13"],
      ["Luis Ortega", "Owner"],
    ],
  );

  const partId = maya.wrap.partId;
  const saved = act(confirmed.call, "agt_maya", {
    type: "save_outcome",
    partId,
    outcome: "Passed to Luis Ortega",
  }, T0 + 4000);
  const done = rec(saved.call, "agt_maya", T0 + 5000);
  assert.equal(done.screen, "done");
  assert.equal(done.done.outcome, "Passed to Luis Ortega");
  assert.equal(done.finalOutcome, "Passed to Luis Ortega");
  assert.ok(done.done.message);
});

test("three-way record shows joined time, owner controls and colleague Mute and Leave", () => {
  const start = T0 - 220_000;
  const joinAt = start + 45_000;
  const call = baseCall(T0, { connectedAt: start });
  const offered = act(call, "agt_maya", { type: "bring_in", agentId: "agt_luis" }, joinAt - 3000);
  const joiningCall = act(offered.call, "agt_luis", { type: "answer" }, joinAt - 3000);

  const joining = rec(joiningCall.call, "agt_luis", joinAt - 2000);
  assert.equal(joining.screen, "joining");
  assert.equal(joining.role, "colleague");
  assert.equal(joining.bar.state, "Connecting");
  assert.deepEqual(joining.bar.actions, ["leave"]);

  const joined = act(joiningCall.call, "agt_luis", { type: "confirm_live" }, joinAt);
  assert.equal(joined.ok, true);
  const owner = rec(joined.call, "agt_maya", T0);
  assert.equal(owner.screen, "three-way");
  assert.equal(owner.role, "owner");
  assert.equal(owner.bar.tone, "live");
  assert.equal(owner.bar.state, "Connected");
  assert.equal(owner.bar.hint, "");
  assert.equal(owner.bar.hero, true);
  assert.equal(owner.bar.big, true);
  assert.equal(owner.bar.timeStart, iso(start));
  assert.deepEqual(owner.bar.actions, ["mute", "hold", "leave", "hangup"]);
  assert.deepEqual(
    owner.participants.map((p) => [p.name, p.detail]),
    [
      ["Jordan Alvarez", "Caller"],
      ["Maya Chen", "You, owner"],
      ["Luis Ortega", "Referral Coordinator, joined 00:45"],
    ],
  );

  const colleague = rec(joined.call, "agt_luis", T0);
  assert.equal(colleague.screen, "three-way");
  assert.equal(colleague.role, "colleague");
  assert.deepEqual(colleague.bar.actions, ["mute", "leave"]);
  assert.equal(colleague.bar.buttons[0].shortcut, "M");
  assert.equal(colleague.bar.hero, true);
  assert.equal(colleague.bar.big, true);
});

test("take the caller and reconnect record", () => {
  const consult = consultCall(T0);
  const lost = act(consult, "agt_maya", { type: "staff_lost", agentId: "agt_maya" }, T0 + 1000);
  assert.equal(lost.ok, true);
  assert.equal(lost.call.transfer.state, "owner_lost");

  const take = rec(lost.call, "agt_luis", T0 + 2000);
  assert.equal(take.screen, "take");
  assert.equal(take.role, "target");
  assert.equal(take.bar.tone, "ringing");
  assert.equal(take.bar.state, "Take the caller");
  assert.deepEqual(take.bar.actions, ["take"]);
  assert.equal(take.take.button, "Take the caller");
  assert.match(take.take.copy, /Maya Chen’s screen dropped/);
  assert.match(take.take.copy, /Jordan is on hold/);
  assert.equal(take.notesReadOnly, true);

  const reconnect = rec(lost.call, "agt_maya", T0 + 2000);
  assert.equal(reconnect.screen, "owner-lost");
  assert.equal(reconnect.role, "sender");
  assert.equal(reconnect.bar.state, "Reconnecting");
  assert.deepEqual(reconnect.bar.actions, ["back"]);

  const taken = act(lost.call, "agt_luis", { type: "take" }, T0 + 2000);
  assert.equal(taken.ok, true);
  const gate = rec(taken.call, "agt_luis", T0 + 3000);
  assert.equal(gate.screen, "gate");
  assert.equal(gate.gate.userId, "agt_luis");
  assert.equal(gate.bar.hint, "Connecting you to Jordan");
  const confirmed = act(taken.call, "agt_luis", { type: "confirm_live" }, T0 + 3000);
  const live = rec(confirmed.call, "agt_luis", T0 + 9000);
  assert.equal(live.screen, "live");
  assert.equal(live.bar.hint, LIVE_HINT);
});

test("outside records cover dialing, waiting for sound, consult, sent and wrap-up", () => {
  const call = baseCall(T0, { connectedAt: T0 - 133_000 });
  const started = act(call, "agt_maya", {
    type: "start_transfer",
    kind: "talk_first",
    target: { kind: "outside", number: "+1 (415) 555-0142" },
  }, T0 - 5000);
  const tr = started.call.transfer;

  const dialing = rec(started.call, "agt_maya", T0);
  assert.equal(dialing.screen, "outside-dialing");
  assert.equal(dialing.bar.tone, "held");
  assert.equal(dialing.bar.state, "Calling +1 (415) 555-0142");
  assert.equal(dialing.bar.hint, "Jordan is on hold");
  assert.deepEqual(dialing.bar.actions, ["cancel"]);
  assert.equal(dialing.outside.phase, "dialing");
  assert.equal(dialing.outside.number, "+1 (415) 555-0142");

  const answered = onOutsideEvent(started.call, { legId: tr.outside_leg_id, event: "answered", now: T0 });
  assert.equal(answered.ok, true);
  const waiting = rec(answered.call, "agt_maya", T0 + 1000);
  assert.equal(waiting.screen, "outside-waiting");
  assert.equal(waiting.bar.state, "Waiting for +1 (415) 555-0142");
  assert.ok(waiting.bar.hint);
  assert.equal(waiting.outside.phase, "answered");

  const sound = onOutsideEvent(answered.call, { legId: tr.outside_leg_id, event: "first_sound", now: T0 + 2000 });
  assert.equal(sound.ok, true);
  const consult = rec(sound.call, "agt_maya", T0 + 12_000);
  assert.equal(consult.screen, "private-talk");
  assert.equal(consult.bar.state, "Private talk with +1 (415) 555-0142");
  assert.equal(consult.bar.hint, "Jordan can’t hear you");
  assert.deepEqual(consult.bar.actions, ["mute", "send", "go_back"]);
  assert.equal(consult.privateTalk.sendLabel, "Send to outside");
  assert.equal(consult.privateTalk.goBackLabel, "Go back to Jordan");
  assert.equal(consult.outside.phase, "consult");

  const sent = act(sound.call, "agt_maya", { type: "send" }, T0 + 12_000);
  assert.equal(sent.ok, true);
  const sentView = rec(sent.call, "agt_maya", T0 + 12_100);
  assert.equal(sentView.screen, "waiting");
  assert.equal(sentView.wait.kind, "outside");
  assert.equal(sentView.bar.state, "Sending to outside");

  const live = act(sent.call, "agt_maya", { type: "confirm_live", userId: "@outside" }, T0 + 12_500);
  // confirm_live targets the viewer; the outside live event is driven by the relay.
  assert.equal(live.ok, true);
  const outsideLive = act(sent.call, "agt_luis", { type: "outside", event: "first_sound", legId: tr.outside_leg_id }, T0 + 12_500);
  assert.equal(outsideLive.ok, true);
  const handoff = onRelayUserLive(sent.call, {
    userId: "@outside",
    transferId: tr.id,
    v: 1,
    now: T0 + 12_500,
  });
  assert.equal(handoff.ok, true);
  const wrap = rec(handoff.call, "agt_maya", T0 + 13_000);
  assert.equal(wrap.screen, "wrap-up");
  assert.equal(wrap.wrap.preset, "Passed to outside");
  assert.equal(wrap.bar.hint, "Passed to outside · ready to save");
  assert.equal(wrap.bar.who.sub, "Handed to outside");
  assert.match(wrap.participants[0].detail, /Caller, with outside/);
});

test("line dialing and accepted line wrap-up", () => {
  const call = baseCall(T0);
  const started = act(call, "agt_maya", {
    type: "start_transfer",
    kind: "send_straight",
    target: { kind: "line", id: "line_nurse" },
  }, T0 - 3000);
  const dialing = rec(started.call, "agt_maya", T0);
  assert.equal(dialing.screen, "line-dialing");
  assert.equal(dialing.bar.tone, "live");
  assert.equal(dialing.bar.state, "Connected");
  assert.equal(dialing.bar.hint, "Sending to Tier 2 Triage");
  assert.deepEqual(dialing.bar.actions, ["mute", "hold", "cancel"]);
  assert.equal(dialing.bar.timeStart, iso(T0 - 133_000));

  const accepted = act(started.call, "agt_maya", { type: "line", accepted: true }, T0);
  assert.equal(accepted.ok, true);
  const wrap = rec(accepted.call, "agt_maya", T0 + 4000);
  assert.equal(wrap.screen, "wrap-up");
  assert.equal(wrap.wrap.preset, "Passed to Tier 2 Triage");
  assert.equal(wrap.bar.who.sub, "Handed to Tier 2 Triage");
  assert.equal(wrap.bar.hint, "Passed to Tier 2 Triage · ready to save");
  assert.equal(wrap.participants[0].detail, "Caller, with Tier 2 Triage");
});

test("wrap-up after call end is Not recorded until the owner chooses an outcome", () => {
  const ended = act(baseCall(), "agt_maya", { type: "caller_hung_up" });
  const r = rec(ended.call, "agt_maya", T0 + 2000);
  assert.equal(r.screen, "wrap-up");
  assert.equal(r.wrap.preset, null);
  assert.equal(r.wrap.selected, null);
  assert.equal(r.wrap.hint, "Not recorded · choose an outcome");
  assert.equal(r.bar.hint, "Not recorded · choose an outcome");
  assert.equal(r.bar.who.sub, "Call ended");
  assert.deepEqual(r.wrap.options, OUTCOMES);
  assert.equal(r.participants[0].detail, "Caller, call ended");
  assert.equal(r.participants[1].detail, "You, part ended 02:13");
});

test("viewers who are not on the call see an observer summary; no call is idle", () => {
  const r = rec(baseCall(), "agt_priya", T0);
  assert.equal(r.screen, "observer");
  assert.equal(r.bar.tone, "idle");
  assert.deepEqual(r.bar.actions, []);

  const idle = buildRecord({ call: null, staff: STAFF, viewerId: "agt_maya", now: T0 });
  assert.equal(idle.screen, "idle");
  assert.deepEqual(idle.bar.actions, []);
});
