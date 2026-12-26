import test from "node:test";
import assert from "node:assert/strict";
import {
  needsTransferScreen,
  pickTransferCall,
  transferPhoneCall,
  transferRecordInput,
  transferRouteAction,
  transferWork,
} from "../components/transfers/wire.mjs";
import { runAction } from "./helpers/transfer-fixtures.mjs";
import { buildRecord } from "../components/transfers/record.mjs";
import { describeTransfer } from "../components/workspace/bar.mjs";
import { readFile } from "node:fs/promises";
import { hangUp, onOutsideEvent, openOwnerPart } from "../lib/transfers.mjs";

const T0 = Date.parse("2026-12-24T12:00:00.000Z");
const iso = (ms) => new Date(ms).toISOString();
const MAYA = "agt_maya";
const LUIS = "agt_luis";
const PRIYA = "agt_priya";
const OWEN = "agt_owen";
const STAFF = [
  { agentId: MAYA, name: "Maya Chen", role: "Intake Coordinator" },
  { agentId: LUIS, name: "Luis Ortega", role: "Referral Coordinator" },
  { agentId: PRIYA, name: "Priya Shah", role: "Triage Nurse" },
  { agentId: OWEN, name: "Owen Blake", role: "Intake Coordinator" },
];
const LINES = [
  { id: "q_intake", name: "General Support", open: true },
  { id: "q_triage", name: "Tier 2 Triage", open: true },
];
const presence = (now) => ({
  [MAYA]: { state: "Available", ready: true, mic_granted: true, seen_at: iso(now) },
  [LUIS]: { state: "Available", ready: true, mic_granted: true, seen_at: iso(now) },
  [PRIYA]: { state: "Available", ready: true, mic_granted: true, seen_at: iso(now) },
  [OWEN]: { state: "Away", ready: true, mic_granted: true, seen_at: iso(now) },
});

function baseCall(now = T0, id = "call_jordan") {
  const call = {
    id,
    state: "bridged",
    direction: "inbound",
    agent_id: MAYA,
    queue_id: "q_intake",
    caller_label: "Jordan Alvarez",
    caller_number: "+14155550181",
    reason: "New home-health intake after hospital discharge",
    notes: "Prefers morning visits.",
    queue_entered_at: iso(now - 41_000),
    connected_at: iso(now - 133_000),
    created_at: iso(now - 133_000),
    disposition: null,
    transfer: null,
    joining: null,
    parts: [],
  };
  return openOwnerPart(call, { agentId: MAYA, name: "Maya Chen", now: now - 133_000 });
}

function act(call, viewerId, action, now = T0) {
  const ctx = { viewerId, now, presence: presence(now), lines: LINES };
  const result = runAction(call, STAFF, ctx, action);
  assert.equal(result.ok, true, `action ${action.type} refused: ${result.error}`);
  return result.call;
}

function snapshotWith(...calls) {
  return { calls, staff: STAFF, lines: LINES, presence: presence(T0) };
}

function recordOf(call, viewerId, now = T0, extra = {}) {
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

function offerCall(kind = "talk_first", at = T0, id = "call_jordan") {
  return act(baseCall(at, id), MAYA, {
    type: "start_transfer",
    kind,
    target: { kind: "agent", id: LUIS },
  }, at);
}

function consultCall(at = T0, id = "call_jordan") {
  const offered = offerCall("talk_first", at, id);
  return act(offered, LUIS, { type: "answer" }, at);
}

function handedOverCall(at = T0, id = "call_jordan") {
  const consulted = consultCall(at, id);
  const sent = act(consulted, MAYA, { type: "send" }, at);
  return act(sent, LUIS, { type: "confirm_live" }, at);
}

test("needsTransferScreen is true for transfer, joining, lost owner, several people or an unsaved ended part", () => {
  const plain = baseCall();
  assert.equal(needsTransferScreen(null), false);
  assert.equal(needsTransferScreen({}), false);
  assert.equal(needsTransferScreen(plain), false, "ordinary call with one open owner part");

  const ended = {
    ...plain,
    state: "ended",
    parts: [{ ...plain.parts[0], ended_at: iso(T0), outcome: "Resolved" }],
  };
  assert.equal(needsTransferScreen(ended), false, "plain ended call with its outcome");

  const awaiting = {
    ...plain,
    state: "ended",
    parts: [{ ...plain.parts[0], ended_at: iso(T0), outcome: null }],
  };
  assert.equal(needsTransferScreen(awaiting), true, "unsaved ended part");

  const offered = offerCall();
  assert.equal(needsTransferScreen(offered), true, "call.transfer");

  const consulted = consultCall();
  const sent = act(consulted, MAYA, { type: "send" });
  assert.equal(needsTransferScreen(sent), true, "handover gate still has call.transfer");

  const live = act(sent, LUIS, { type: "confirm_live" });
  assert.equal(live.transfer, null);
  assert.equal(needsTransferScreen(live), true, "two people in parts after handover");

  const connected = baseCall();
  const bringing = act(connected, MAYA, { type: "bring_in", agentId: LUIS });
  assert.equal(needsTransferScreen(bringing), true);

  const joining = {
    ...baseCall(),
    joining: { agentId: LUIS, name: "Luis Ortega", transferId: "tr_x", role: "brought_in" },
  };
  assert.equal(needsTransferScreen(joining), true, "call.joining");

  const lost = {
    ...baseCall(),
    agent_id: null,
    state: "transferring",
    owner_lost_at: iso(T0),
    owner_lost_candidates: [{ agentId: MAYA, name: "Maya Chen", role: "owner" }],
  };
  assert.equal(needsTransferScreen(lost), true, "owner_lost_at");

  const gated = { ...baseCall(), gate_staff: [MAYA] };
  assert.equal(needsTransferScreen(gated), true, "waiting for the caller to come back");
});

test("transferPhoneCall joins after answering and keeps anyone with an open part joined", () => {
  assert.equal(transferPhoneCall(null, LUIS), "");
  assert.equal(transferPhoneCall(baseCall(), LUIS), "");
  const offered = offerCall("talk_first", T0, "call_tp");
  assert.equal(transferPhoneCall(offered, LUIS), "", "do not join while the offer is ringing");
  assert.equal(transferPhoneCall(offered, MAYA), "call_tp", "owner keeps the phone on the call");
  const accepted = { ...offered, transfer: { ...offered.transfer, state: "accepting" } };
  assert.equal(transferPhoneCall(accepted, LUIS), "call_tp");
  assert.equal(transferPhoneCall(accepted, MAYA), "call_tp");
  const consulting = consultCall(T0, "call_tc");
  assert.equal(transferPhoneCall(consulting, LUIS), "call_tc");
  assert.equal(transferPhoneCall(consulting, PRIYA), "");
  const lostBase = baseCall();
  const reloadLost = {
    ...lostBase,
    agent_id: null,
    state: "transferring",
    owner_lost_at: iso(T0),
    owner_lost_kind: "single",
    owner_lost_candidates: [{ agentId: MAYA, name: "Maya Chen", role: "owner" }],
    parts: [{ ...lostBase.parts[0], ended_at: iso(T0), end_reason: "dropped" }],
  };
  assert.equal(transferPhoneCall(reloadLost, MAYA), "call_jordan", "reloading owner rejoins during the grace window");
  assert.equal(transferPhoneCall(reloadLost, LUIS), "", "nobody else joins while the caller is held");
  const joining = {
    ...baseCall(),
    joining: { agentId: LUIS, name: "Luis Ortega", transferId: "tr_j", role: "brought_in" },
  };
  assert.equal(transferPhoneCall(joining, LUIS), "call_jordan");

  const dropped = act(consultCall(T0, "call_lost"), MAYA, { type: "staff_lost", agentId: MAYA }, T0 + 1000);
  assert.equal(transferPhoneCall(dropped, MAYA), "call_lost", "dropped owner rejoins while owner-lost is showing");
  assert.equal(transferPhoneCall(dropped, LUIS), "", "target keeps the take screen and does not auto-join");
  assert.equal(transferPhoneCall(dropped, PRIYA), "");
  assert.equal(transferPhoneCall({ ...dropped, state: "ended" }, MAYA), "");
  const candidateLost = {
    ...baseCall(),
    state: "transferring",
    agent_id: null,
    owner_lost_at: iso(T0),
    owner_lost_candidates: [{ agentId: MAYA, name: "Maya Chen", role: "owner" }],
  };
  assert.equal(transferPhoneCall(candidateLost, MAYA), "call_jordan", "owner-lost candidate rejoins");
  assert.equal(transferPhoneCall(candidateLost, PRIYA), "");
  assert.equal(
    transferPhoneCall({ ...candidateLost, state: "ended" }, MAYA),
    "",
    "ended call never joins",
  );
  assert.equal(transferPhoneCall(joining, MAYA), "call_jordan", "owner keeps the phone on the call");
  const joined = {
    ...baseCall(),
    joining: null,
    parts: [
      ...baseCall().parts,
      { id: "part_luis", agent_id: LUIS, name: "Luis Ortega", role: "brought_in", started_at: iso(T0), ended_at: null, outcome: null },
    ],
  };
  assert.equal(transferPhoneCall(joined, LUIS), "call_jordan", "open part stays joined after call.joining clears");
  assert.equal(transferPhoneCall(joined, PRIYA), "");
  const endedPart = {
    ...baseCall(),
    parts: [
      ...baseCall().parts,
      { id: "part_luis", agent_id: LUIS, name: "Luis Ortega", role: "brought_in", started_at: iso(T0), ended_at: iso(T0 + 5000), end_reason: "left", outcome: "Resolved" },
    ],
  };
  assert.equal(transferPhoneCall(endedPart, LUIS), "", "ended part leaves the phone");
});

test("transferPhoneCall leaves supervision joined parts to the supervision bar", () => {
  const call = {
    ...baseCall(),
    supervision: [
      { id: "s1", supervisor_id: PRIYA, name: "Priya Shah", mode: "join", target_id: MAYA, state: "active" },
    ],
    parts: [
      ...baseCall().parts,
      {
        id: "part_priya",
        agent_id: PRIYA,
        name: "Priya Shah",
        role: "joined_out_loud",
        started_at: iso(T0),
        ended_at: null,
        outcome: null,
        preset: "Joined to help",
      },
    ],
  };
  assert.equal(transferPhoneCall(call, PRIYA), "", "supervision join is not a transfer phone call");
  assert.equal(transferPhoneCall(call, MAYA), "call_jordan", "owner keeps the phone on the call");
  const listening = {
    ...call,
    supervision: [{ ...call.supervision[0], mode: "listen", target_id: null }],
    parts: call.parts.map((part) =>
      part.role === "joined_out_loud"
        ? { ...part, ended_at: iso(T0 + 1000), end_reason: "left" }
        : part,
    ),
  };
  assert.equal(transferPhoneCall(listening, PRIYA), "", "back to listening keeps no phone target");
});

test("transferWork is true only for the people who have work on that transfer call", () => {
  const plain = baseCall();
  assert.equal(transferWork(plain, MAYA), false, "no transfer work on an ordinary call");
  assert.equal(transferWork(null, MAYA), false);
  assert.equal(transferWork(plain, ""), false);

  const offered = offerCall();
  assert.equal(transferWork(offered, MAYA), true, "sender waiting for offered colleague");
  assert.equal(transferWork(offered, LUIS), true, "offered colleague has the offer card");
  assert.equal(transferWork(offered, PRIYA), false, "unrelated colleague has no work");
  assert.equal(transferWork(offered, OWEN), false);

  const consulted = consultCall();
  assert.equal(transferWork(consulted, MAYA), true);
  assert.equal(transferWork(consulted, LUIS), true);
  assert.equal(transferWork(consulted, PRIYA), false);

  const live = handedOverCall();
  assert.equal(live.agent_id, LUIS);
  assert.equal(live.parts.length, 2);
  assert.equal(transferWork(live, MAYA), true, "sender has a finished part awaiting an outcome");
  assert.equal(transferWork(live, LUIS), true, "new owner still has the caller");
  assert.equal(transferWork(live, PRIYA), false);

  const mayaPart = live.parts.find((p) => p.agent_id === MAYA);
  const saved = act(live, MAYA, {
    type: "save_outcome",
    partId: mayaPart.id,
    outcome: "Passed to Luis Ortega",
  });
  assert.equal(transferWork(saved, MAYA), false, "sender's work is done once the outcome is saved");
  assert.equal(transferWork(saved, LUIS), true);
});

test("pickTransferCall picks live work before ended work, newest first, then id", () => {
  assert.equal(pickTransferCall({ calls: [baseCall()] }, MAYA), null);
  const offered = offerCall("talk_first", T0 + 1000, "call_b");
  const snap = snapshotWith(baseCall(), offered);
  assert.equal(pickTransferCall(snap, LUIS)?.id, offered.id);
  assert.equal(pickTransferCall(snap, PRIYA), null);
  assert.equal(pickTransferCall(snap, ""), null, "a viewer with no staff link gets no transfer work");

  const first = offerCall("talk_first", T0 + 1000, "call_a");
  const second = offerCall("talk_first", T0 + 5000, "call_c");
  assert.equal(pickTransferCall(snapshotWith(first, second), MAYA).id, "call_c", "newest first");
  const tied = { ...first, connected_at: second.connected_at };
  assert.equal(pickTransferCall(snapshotWith(first, tied), MAYA)?.id, "call_a", "same time sorts by id");

  const endedForMaya = hangUp(
    act(handedOverCall(T0, "call_x"), LUIS, { type: "hang_up" }),
    { actorId: LUIS, now: T0 + 1000 },
  ).call;
  const liveForMaya = offerCall("talk_first", T0 - 2000, "call_y");
  assert.equal(
    pickTransferCall(snapshotWith(endedForMaya, liveForMaya), MAYA)?.id,
    "call_y",
    "live call comes before an ended call with an outcome form",
  );
  assert.equal(
    pickTransferCall(snapshotWith(endedForMaya), MAYA)?.id,
    "call_x",
    "ended call with an unsaved part still shows its outcome form",
  );
});

test("transferRecordInput turns the saved snapshot into buildRecord input for each screen", () => {
  const offered = offerCall();
  const snap = snapshotWith(offered);

  const luisInput = transferRecordInput({ snapshot: snap, viewerId: LUIS, now: T0 });
  assert.deepEqual(Object.keys(luisInput).sort(), [
    "call",
    "lines",
    "now",
    "panel",
    "presence",
    "staff",
    "viewerId",
  ]);
  assert.equal(luisInput.call.id, offered.id);
  assert.equal(luisInput.viewerId, LUIS);
  const luisRecord = buildRecord(luisInput);
  assert.equal(luisRecord.screen, "offer");
  assert.equal(luisRecord.caller.name, "Jordan Alvarez");
  assert.match(luisRecord.caller.reason, /home-health intake/);
  assert.equal(luisRecord.caller.notes, "Prefers morning visits.");

  const mayaRecord = buildRecord(transferRecordInput({ snapshot: snap, viewerId: MAYA, now: T0 }));
  assert.equal(mayaRecord.screen, "waiting");
  assert.deepEqual(
    mayaRecord.picker.rows.filter((r) => r.kind === "line").map((r) => [r.id, r.status]),
    [["q_intake", "Open"], ["q_triage", "Open"]],
  );

  assert.equal(transferRecordInput({ snapshot: snap, viewerId: PRIYA, now: T0 }), null);

  const live = handedOverCall();
  const liveSnap = snapshotWith(live);
  const mayaWrap = buildRecord(transferRecordInput({ snapshot: liveSnap, viewerId: MAYA, now: T0 }));
  assert.equal(mayaWrap.screen, "wrap-up");
  assert.ok(mayaWrap.wrap?.partId);
  const luisLive = buildRecord(
    transferRecordInput({ snapshot: liveSnap, viewerId: LUIS, now: T0, panel: "transfer" }),
  );
  assert.equal(luisLive.screen, "live");
  assert.equal(luisLive.role, "owner");

  const explicit = transferRecordInput({
    snapshot: snap,
    viewerId: MAYA,
    now: T0,
    panel: "outside",
    call: offered,
    gateV: 3,
  });
  assert.equal(explicit.panel, "outside");
  assert.equal(explicit.gateV, 3);
});

test("transferRouteAction maps screen presses to route actions and drops relay facts", () => {
  const withTransfer = { transfer: { id: "tr_7" } };
  assert.deepEqual(
    transferRouteAction(
      { type: "start_transfer", kind: "talk_first", target: { kind: "agent", id: LUIS } },
      {},
    ),
    { action: "start", kind: "talk_first", target: { kind: "agent", id: LUIS } },
  );
  assert.deepEqual(
    transferRouteAction(
      { type: "start_transfer", kind: "send_straight", target: { kind: "line", id: "q_intake" } },
      {},
    ),
    { action: "start", kind: "send_straight", target: { kind: "line", id: "q_intake" } },
  );
  assert.deepEqual(
    transferRouteAction(
      { type: "start_transfer", kind: "talk_first", target: { kind: "outside", number: "+14155550142" } },
      {},
    ),
    { action: "start", kind: "talk_first", target: { kind: "outside", number: "+14155550142" } },
  );
  assert.equal(transferRouteAction({ type: "start_transfer", target: {} }, {}), null);
  assert.equal(
    transferRouteAction({ type: "start_transfer", target: { kind: "outside", number: "" } }, {}),
    null,
  );

  assert.deepEqual(transferRouteAction({ type: "bring_in", agentId: LUIS }, {}), {
    action: "bringIn",
    targetId: LUIS,
  });
  assert.equal(transferRouteAction({ type: "bring_in" }, {}), null);

  for (const [type, action] of [
    ["answer", "answer"],
    ["decline", "decline"],
    ["cancel", "cancel"],
    ["send", "sendNow"],
    ["go_back", "goBack"],
    ["take", "take"],
    ["back", "back"],
  ]) {
    assert.deepEqual(transferRouteAction({ type }, withTransfer), { action, transferId: "tr_7" });
    assert.deepEqual(transferRouteAction({ type }, { joining: { transferId: "tr_j" } }), {
      action,
      transferId: "tr_j",
    });
  }
  assert.deepEqual(transferRouteAction({ type: "leave" }, withTransfer), { action: "leave" });
  assert.deepEqual(transferRouteAction({ type: "hang_up" }, withTransfer), { action: "hangUp" });
  assert.deepEqual(
    transferRouteAction({ type: "save_outcome", partId: "p_2", outcome: "Resolved" }, withTransfer),
    { action: "saveOutcome", partId: "p_2", outcome: "Resolved" },
  );
  assert.deepEqual(
    transferRouteAction(
      { type: "save_outcome", partId: "p_2", outcome: "Resolved", notes: "Fictional follow-up" },
      withTransfer,
    ),
    {
      action: "saveOutcome",
      partId: "p_2",
      outcome: "Resolved",
      notes: "Fictional follow-up",
    },
  );
  assert.equal(transferRouteAction({ type: "save_outcome", partId: "p_2" }, withTransfer), null);

  for (const type of [
    "confirm_live",
    "target_connected",
    "outside",
    "outside_timer",
    "line",
    "confirm_timeout",
    "staff_lost",
    "staff_back",
    "caller_hung_up",
    "tick",
    "offer_expired",
    "reap",
    "bogus",
  ]) {
    assert.equal(transferRouteAction({ type }, withTransfer), null, type);
  }
});


test("every action of every bar.mjs screen has a route action or a local handler", async () => {
  const LOCAL_HANDLERS = new Set(["toggle_mute", "toggle_hold", "toggle_keys", "toggle_transfer"]);
  const seenScreens = new Set();
  const seenActions = new Map();
  const add = (record, viewerId = "") => {
    seenScreens.add(record.screen);
    for (const button of record.bar.buttons) {
      const key = `${record.screen}:${button.name}`;
      if (!seenActions.has(key)) seenActions.set(key, { screen: record.screen, event: button.event });
      assert.ok(
        LOCAL_HANDLERS.has(button.event) || transferRouteAction({ type: button.event }, {}),
        `${record.screen} action ${button.name} (${button.event}) has no route action or local handler`,
      );
    }
  };

  add(describeTransfer({}), "idle");
  add(recordOf(baseCall(), MAYA));
  add(recordOf(baseCall(), PRIYA));
  const offered = offerCall();
  add(recordOf(offered, LUIS));
  add(recordOf(offered, MAYA));
  const consulted = consultCall();
  add(recordOf(consulted, MAYA));
  add(recordOf(consulted, LUIS));
  const sent = act(consulted, MAYA, { type: "send" });
  add(recordOf(sent, LUIS));
  add(recordOf(sent, MAYA));
  const lost = act(consulted, MAYA, { type: "staff_lost", agentId: MAYA }, T0 + 1000);
  add(recordOf(lost, LUIS, T0 + 2000));
  add(recordOf(lost, MAYA, T0 + 2000));
  const bringing = act(baseCall(T0, "call_bring"), MAYA, { type: "bring_in", agentId: LUIS });
  const joiningCall = act(bringing, LUIS, { type: "answer" });
  add(recordOf(joiningCall, LUIS));
  const joined = act(joiningCall, LUIS, { type: "confirm_live" });
  add(recordOf(joined, MAYA));
  add(recordOf(joined, LUIS));
  const lineStarted = act(baseCall(T0, "call_line"), MAYA, {
    type: "start_transfer",
    kind: "send_straight",
    target: { kind: "line", id: "q_intake" },
  });
  add(recordOf(lineStarted, MAYA));
  const outsideStarted = act(baseCall(T0, "call_out"), MAYA, {
    type: "start_transfer",
    kind: "talk_first",
    target: { kind: "outside", number: "+14155550142" },
  });
  add(recordOf(outsideStarted, MAYA));
  const answeredOutside = onOutsideEvent(outsideStarted, {
    legId: outsideStarted.transfer.outside_leg_id,
    event: "answered",
    now: T0 + 1000,
  });
  assert.equal(answeredOutside.ok, true);
  add(recordOf(answeredOutside.call, MAYA, T0 + 1000));
  const soundOutside = onOutsideEvent(answeredOutside.call, {
    legId: outsideStarted.transfer.outside_leg_id,
    event: "first_sound",
    now: T0 + 2000,
  });
  assert.equal(soundOutside.ok, true);
  const sentOutside = act(soundOutside.call, MAYA, { type: "send" }, T0 + 3000);
  add(recordOf(sentOutside, MAYA, T0 + 3000));
  const handed = handedOverCall();
  const wrap = recordOf(handed, MAYA);
  add(wrap);
  const mayaPart = handed.parts.find((part) => part.agent_id === MAYA);
  const doneCall = act(handed, MAYA, {
    type: "save_outcome",
    partId: mayaPart.id,
    outcome: "Passed to Luis Ortega",
  });
  add(recordOf(doneCall, MAYA));
  add(recordOf(handed, PRIYA));

  const source = await readFile(new URL("../components/workspace/bar.mjs", import.meta.url), "utf8");
  const sourceScreens = new Set();
  for (const line of source.split("\n")) {
    const match = line.match(/screen:\s*(.*?),\s*role:/);
    if (!match) continue;
    for (const quoted of match[1].matchAll(/"([a-z-]+)"/g)) sourceScreens.add(quoted[1]);
  }
  for (const screen of sourceScreens) {
    assert.ok(seenScreens.has(screen), `bar.mjs screen ${screen} was not covered by the action test`);
  }
  for (const event of ["answer", "decline", "cancel", "send", "go_back", "take", "leave", "hang_up", "back"]) {
    assert.ok(
      [...seenActions.values()].some((row) => row.event === event),
      `bar.mjs action ${event} was not covered by the action test`,
    );
  }
});
