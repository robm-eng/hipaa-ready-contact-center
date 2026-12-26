import test from "node:test";
import assert from "node:assert/strict";
import {
  OFFER_MS,
  ACCEPT_MS,
  OUTSIDE_ANSWER_MS,
  OUTSIDE_SOUND_MS,
  HANDOVER_MS,
  LINE_REPLY_MS,
  JOIN_MS,
  OWNER_LOST_MS,
  OUTSIDE_LIMIT_MS,
  OUTSIDE_LIMIT_SECS,
  OUTSIDE_REAP_MS,
  openOwnerPart,
  ownerOf,
  liveParts,
  startTransfer,
  startBringIn,
  onOfferAnswer,
  onTargetConnected,
  onOfferDecline,
  onOfferExpired,
  cancelTransfer,
  goBack,
  sendNow,
  onOutsideEvent,
  onOutsideTimer,
  onRelayUserLive,
  onRelayConfirmTimeout,
  onLineAnswer,
  leaveCall,
  hangUp,
  onCallerEnded,
  onParticipantLost,
  onParticipantBack,
  takeCaller,
  onTakeExpired,
  reapOutside,
  savePartOutcome,
  wrapUpFor,
  finalResult,
  pickable,
  offerPreview,
  relayWanted,
  relayControlForCall,
  tick,
  deadlinesFor,
} from "../lib/transfers.mjs";

const T0 = Date.parse("2026-12-24T12:00:00.000Z");
const iso = (ms) => new Date(ms).toISOString();
const STAFF = [
  { agentId: "a", name: "Ava", role: "agent" },
  { agentId: "b", name: "Bea", role: "agent" },
  { agentId: "c", name: "Cal", role: "agent" },
];
function available(now = T0) {
  const out = {};
  for (const s of STAFF) {
    out[s.agentId] = { state: "Available", ready: true, mic_granted: true, seen_at: now };
  }
  return out;
}
function baseCall(now = T0) {
  const call = {
    id: "call1",
    state: "bridged",
    agent_id: "a",
    queue_id: "line1",
    caller_label: "Casey",
    caller_number: "+15550100",
    reason: "Help",
    notes: "note",
    queue_entered_at: iso(now - 10000),
    connected_at: iso(now - 5000),
    disposition: null,
    transfer: null,
    parts: [],
  };
  return openOwnerPart(call, { agentId: "a", name: "Ava", now: now - 5000 });
}
const clone = (v) => structuredClone(v);
const cmdTypes = (r) => r.commands.map((c) => c.t);
const bodyOf = (r) => r.commands.filter((c) => c.t === "body").at(-1)?.body;
const lastPart = (call, agentId) => call.parts.filter((p) => p.agent_id === agentId).at(-1);

function startOff(now, opts = {}) {
  const kind = opts.kind ?? "send_straight";
  const target = opts.target ?? { kind: "agent", id: "b", label: "Bea" };
  const r = startTransfer(baseCall(now), STAFF, {
    actorId: "a", kind, target, now, presence: available(now),
  });
  assert.equal(r.ok, true);
  return r;
}

test("outside transfer time limit is 14000 seconds", () => {
  assert.equal(OUTSIDE_LIMIT_SECS, 14000);
  assert.equal(OUTSIDE_LIMIT_MS, 14000 * 1000);
});

test("startTransfer send_straight to colleague: record, offer 25s, caller on hold", () => {
  const r = startOff(T0, { kind: "send_straight" });
  const c = r.call;
  assert.equal(c.state, "transferring");
  assert.equal(c.transfer.kind, "send_straight");
  assert.equal(c.transfer.state, "offering");
  assert.equal(c.transfer.offer_id, "off_call1_1");
  assert.equal(c.transfer.expires_at, iso(T0 + OFFER_MS));
  assert.equal(c.transfer.outside_leg_id, null);
  assert.equal(c.agent_id, "a");
  assert.deepEqual(cmdTypes(r), ["offerAgent", "body"]);
  const offer = r.commands[0];
  assert.equal(offer.agentId, "b");
  assert.equal(offer.expiresAt, iso(T0 + OFFER_MS));
  assert.equal(offer.preview.callerName, "Casey");
  assert.equal(offer.preview.fromName, "Ava");
  assert.equal(offer.preview.reason, "Help");
  assert.deepEqual(bodyOf(r), relayWanted(c));
  assert.equal(bodyOf(r).hold, true);
  assert.deepEqual(bodyOf(r).talk, []);
  assert.equal("v" in bodyOf(r), false);
});

test("startTransfer talk_first to colleague and to outside; start line send straight", () => {
  const r1 = startOff(T0, { kind: "talk_first" });
  assert.equal(r1.call.transfer.kind, "talk_first");
  assert.equal(bodyOf(r1).hold, true);
  const r2 = startOff(T0, {
    kind: "talk_first",
    target: { kind: "outside", id: "+15550199", label: "Oak Clinic" },
  });
  assert.equal(r2.call.state, "transferring");
  assert.equal(r2.call.transfer.state, "dialing");
  assert.equal(r2.call.transfer.outside_leg_id, "leg_outside_call1_1");
  assert.equal(r2.call.transfer.to, "+15550199");
  const dial = r2.commands[0];
  assert.deepEqual(dial, {
    t: "dialOutside",
    to: "+15550199",
    legRole: "outside",
    stream: "@outside",
    timeoutSecs: 30,
    timeLimitSecs: 14000,
  });
  assert.equal(bodyOf(r2).hold, true);
  const r3 = startOff(T0, {
    kind: "send_straight",
    target: { kind: "line", id: "line1", label: "Intake Line" },
  });
  assert.equal(r3.call.state, "bridged");
  assert.equal(r3.call.transfer.state, "dialing");
  assert.deepEqual(r3.commands, [{ t: "lineCheck", lineId: "line1" }]);
  // line talk_first refused
  const bad = startTransfer(baseCall(T0), STAFF, {
    actorId: "a", kind: "talk_first",
    target: { kind: "line", id: "line1", label: "Intake" }, now: T0, presence: available(T0),
  });
  assert.deepEqual(bad, { ok: false, error: "not_ready" });
});

test("startTransfer guards: not owner, busy transfer, unpickable target, wrong actor", () => {
  const c = baseCall(T0);
  assert.deepEqual(
    startTransfer(c, STAFF, { actorId: "b", kind: "send_straight", target: { kind: "agent", id: "c", label: "Cal" }, now: T0, presence: available(T0) }),
    { ok: false, error: "not_owner" },
  );
  const p = { ...available(T0), c: { state: "Busy", ready: true, mic_granted: true, seen_at: T0 } };
  assert.deepEqual(
    startTransfer(c, STAFF, { actorId: "a", kind: "send_straight", target: { kind: "agent", id: "c", label: "Cal" }, now: T0, presence: p }),
    { ok: false, error: "agent_busy" },
  );
  const r1 = startOff(T0);
  const again = startTransfer(r1.call, STAFF, { actorId: "a", kind: "send_straight", target: { kind: "agent", id: "c", label: "Cal" }, now: T0, presence: available(T0) });
  assert.deepEqual(again, { ok: false, error: "not_free" });
});

test("pickable reasons and ok rows", () => {
  const c = baseCall(T0);
  const p = {
    a: { state: "Available", ready: true, mic_granted: true, seen_at: T0 },
    b: { state: "Available", ready: true, mic_granted: true, seen_at: T0 },
    c: { state: "Wrap-up", ready: true, mic_granted: true, seen_at: T0 },
  };
  let rows = pickable(STAFF, c, p, T0);
  assert.equal(rows.find((x) => x.agentId === "a").reason, "owner");
  assert.equal(rows.find((x) => x.agentId === "b").ok, true);
  assert.equal(rows.find((x) => x.agentId === "c").reason, "not_available");
  p.b = { state: "Available", ready: false, mic_granted: true, seen_at: T0 };
  assert.equal(pickable(STAFF, c, p, T0).find((x) => x.agentId === "b").reason, "not_ready");
  p.b = { state: "Available", ready: true, mic_granted: false, seen_at: T0 };
  assert.equal(pickable(STAFF, c, p, T0).find((x) => x.agentId === "b").reason, "mic_not_granted");
  p.b = { state: "Available", ready: true, mic_granted: true, seen_at: T0 - 60001 };
  assert.equal(pickable(STAFF, c, p, T0).find((x) => x.agentId === "b").reason, "stale_presence");
  // engaged by active offer
  const off = startOff(T0).call;
  p.b = { state: "Available", ready: true, mic_granted: true, seen_at: T0 };
  assert.equal(pickable(STAFF, off, p, T0).find((x) => x.agentId === "b").reason, "engaged");
  // pending wrap-up excludes from picker
  const ended = clone(c);
  ended.parts[0].ended_at = iso(T0);
  ended.parts[0].end_reason = "call_ended";
  assert.equal(pickable(STAFF, ended, p, T0).find((x) => x.agentId === "a").reason, "owner");
  const wrapAgent = { agentId: "c", name: "Cal" };
  const wrapped = clone(ended);
  wrapped.agent_id = "b";
  wrapped.parts.push({ ...ended.parts[0], id: "part_x", seq: 2, agent_id: "c", outcome: null });
  assert.equal(pickable([wrapAgent], wrapped, { c: { state: "Available", ready: true, mic_granted: true, seen_at: T0 } }, T0)[0].reason, "wrap_up");
});

test("pickable and bring-in skip an engaged supervisor", () => {
  const p = available(T0);
  const other = baseCall(T0);
  other.id = "call_sup";
  other.agent_id = "c";
  other.supervision = [
    {
      id: "sv_b_1",
      supervisor_id: "b",
      name: "Bea",
      mode: "listen",
      target_id: null,
      state: "active",
      started_at: iso(T0),
      socket: 7,
      joined_at: null,
      connected_at: iso(T0),
    },
  ];
  const row = pickable(STAFF, baseCall(T0), p, T0, [other]).find((x) => x.agentId === "b");
  assert.equal(row.reason, "engaged");
  assert.equal(row.ok, false);
  assert.deepEqual(
    startBringIn(baseCall(T0), STAFF, {
      actorId: "a",
      agentId: "b",
      now: T0,
      presence: p,
      liveCalls: [other],
    }),
    { ok: false, error: "agent_busy" },
  );
  const self = baseCall(T0);
  self.supervision = other.supervision;
  assert.equal(pickable(STAFF, self, p, T0).find((x) => x.agentId === "b").reason, "engaged");
  const left = baseCall(T0);
  left.supervision = [];
  assert.equal(pickable(STAFF, baseCall(T0), p, T0, [left]).find((x) => x.agentId === "b").ok, true);
});

test("startBringIn offers without changing caller audio; preview has sender", () => {
  const r = startBringIn(baseCall(T0), STAFF, { actorId: "a", agentId: "b", now: T0, presence: available(T0) });
  assert.equal(r.ok, true);
  assert.equal(r.call.state, "bridged");
  assert.equal(r.call.transfer.kind, "bring_in");
  assert.equal(r.call.transfer.state, "offering");
  assert.deepEqual(cmdTypes(r), ["offerAgent"]);
  assert.equal(r.commands[0].agentId, "b");
  assert.deepEqual(relayWanted(r.call), {
    hold: false, waiting: false, speaking: false, end: false, talk: ["a"], consult: [], gate: [], listen: [], coach: [], say: [], rec: null,
  });
});

test("offer preview fields", () => {
  const p = offerPreview(baseCall(T0), STAFF);
  assert.deepEqual(p, {
    callerName: "Casey", phone: "+15550100", queueName: "line1", reason: "Help",
    fromName: "Ava", notes: "note", waitingSince: iso(T0 - 10000),
  });
});

test("send_straight colleague: answer before socket, connect, handover closes A at user_live", () => {
  const now = T0;
  const off = startOff(now, { kind: "send_straight" });
  const tid = off.call.transfer.id;
  const ans = onOfferAnswer(off.call, { agentId: "b", transferId: tid, socketConnected: false, now: now + 1000 });
  assert.equal(ans.ok, true);
  assert.equal(ans.call.transfer.state, "accepting");
  assert.deepEqual(ans.commands, []);
  assert.equal(ans.call.agent_id, "a");
  const conn = onTargetConnected(ans.call, { agentId: "b", transferId: tid, now: now + 1500 });
  assert.equal(conn.ok, true);
  assert.equal(conn.call.agent_id, "b");
  assert.equal(conn.call.state, "bridged");
  assert.equal(conn.call.transfer.state, "accepting");
  const b = bodyOf(conn);
  assert.equal(b.hold, false);
  assert.deepEqual(b.talk, ["b"]);
  assert.equal(conn.call.parts.length, 1); // A still open; B opens at user_live
  assert.equal(conn.call.parts[0].ended_at, null);
  // A stays connected in no list and is not closed yet
  const live = onRelayUserLive(conn.call, { userId: "b", transferId: tid, now: now + 1800 });
  assert.equal(live.ok, true);
  const A = lastPart(live.call, "a");
  const B = lastPart(live.call, "b");
  assert.equal(A.ended_at, iso(now + 1800));
  assert.equal(A.end_reason, "handed_off");
  assert.equal(A.preset, "Passed to Bea");
  assert.equal(B.role, "owner");
  assert.equal(B.ended_at, null);
  assert.equal(B.seq, 2);
  assert.equal(live.call.transfer, null);
  assert.equal(live.call.agent_id, "b");
  assert.ok(cmdTypes(live).includes("startWrapUp"));
  const wrap = live.commands.find((c) => c.t === "startWrapUp");
  assert.deepEqual(wrap, { t: "startWrapUp", agentId: "a", partId: A.id, preset: "Passed to Bea" });
  assert.ok(live.commands.includes(live.commands.find((c) => c.t === "closeBrowser" && c.agentId === "a" && c.reason === "left")));
  // duplicate user_live ignored
  const dup = onRelayUserLive(live.call, { userId: "b", transferId: tid, now: now + 1900 });
  assert.equal(dup.ok, true);
  assert.deepEqual(dup.commands, []);
  assert.deepEqual(dup.call, live.call);
  assert.equal(finalResult(live.call), "Not recorded");
  assert.equal(live.call.disposition, "Not recorded");
});

test("send_straight connected answer completes in one turn; late answer after expiry stale", () => {
  const off = startOff(T0);
  const tid = off.call.transfer.id;
  const late = onOfferAnswer(off.call, { agentId: "b", transferId: tid, socketConnected: true, now: T0 + OFFER_MS });
  assert.deepEqual(late, { ok: false, error: "stale" });
  const r = onOfferAnswer(off.call, { agentId: "b", transferId: tid, socketConnected: true, now: T0 + 2000 });
  assert.equal(r.call.agent_id, "b");
  assert.equal(r.call.state, "bridged");
  assert.deepEqual(bodyOf(r).talk, ["b"]);
  // wrong agent / wrong transfer
  assert.deepEqual(onOfferAnswer(off.call, { agentId: "c", transferId: tid, socketConnected: true, now: T0 }), { ok: false, error: "stale" });
  assert.deepEqual(onOfferAnswer(off.call, { agentId: "b", transferId: "tr_x", socketConnected: true, now: T0 }), { ok: false, error: "stale" });
});

test("talk_first colleague: accept, consult, Go back, Send now with gate handover", () => {
  const off = startOff(T0, { kind: "talk_first" });
  const tid = off.call.transfer.id;
  const acc = onOfferAnswer(off.call, { agentId: "b", transferId: tid, socketConnected: false, now: T0 + 1000 });
  assert.equal(acc.call.transfer.state, "accepting");
  const con = onTargetConnected(acc.call, { agentId: "b", transferId: tid, now: T0 + 1200 });
  assert.equal(con.call.transfer.state, "consulting");
  assert.equal(con.call.state, "transferring");
  assert.equal(con.call.agent_id, "a");
  assert.deepEqual(bodyOf(con), relayWanted(con.call));
  assert.equal(bodyOf(con).hold, true);
  assert.deepEqual(bodyOf(con).consult, ["a", "b"]);
  assert.equal(con.call.parts.length, 1); // private talk opens no part for B
  // go back
  const back = goBack(con.call, { actorId: "a", transferId: tid, now: T0 + 1500 });
  assert.equal(back.ok, true);
  assert.equal(back.call.transfer, null);
  assert.equal(back.call.state, "bridged");
  assert.equal(back.call.agent_id, "a");
  assert.deepEqual(bodyOf(back).talk, ["a"]);
  assert.deepEqual(bodyOf(back).gate, ["a"]); // left private talk, caller held until A confirms
  assert.equal(bodyOf(back).hold, false);
  assert.ok(back.commands.some((c) => c.t === "closeBrowser" && c.agentId === "b" && c.reason === "left"));
  assert.equal(back.call.parts.length, 1);
  // send now
  const sent = sendNow(con.call, { actorId: "a", transferId: tid, now: T0 + 1600 });
  assert.equal(sent.ok, true);
  assert.equal(sent.call.agent_id, "b");
  assert.equal(sent.call.state, "bridged");
  assert.equal(sent.call.transfer.state, "consulting");
  assert.deepEqual(bodyOf(sent).talk, ["b"]);
  assert.deepEqual(bodyOf(sent).gate, ["b"]); // B leaves private talk before hearing caller
  assert.equal(bodyOf(sent).hold, false);
  // A still open until user_live
  assert.equal(lastPart(sent.call, "a").ended_at, null);
  const live = onRelayUserLive(sent.call, { userId: "b", transferId: tid, now: T0 + 1900 });
  assert.equal(lastPart(live.call, "a").end_reason, "handed_off");
  assert.equal(lastPart(live.call, "a").preset, "Passed to Bea");
  assert.equal(lastPart(live.call, "b").role, "owner");
  assert.equal(live.call.transfer, null);
  assert.deepEqual(relayWanted(live.call).gate, []); // B confirmed via user_live
  // sendNow requires connected socket
  const offConn = {
    ...con.call,
    transfer: { ...con.call.transfer, socket_connected: false },
  };
  assert.deepEqual(sendNow(offConn, { actorId: "a", transferId: tid, now: T0 + 1700 }), { ok: false, error: "not_connected" });
});

test("offer decline, expiry, cancel: send_straight back gated, talk_first hold, bring_in unchanged; no part change", () => {
  const off = startOff(T0, { kind: "send_straight" });
  const tid = off.call.transfer.id;
  const dec = onOfferDecline(off.call, { agentId: "b", transferId: tid, now: T0 + 500 });
  assert.equal(dec.ok, true);
  assert.equal(dec.call.transfer, null);
  assert.equal(dec.call.state, "bridged");
  assert.equal(dec.call.agent_id, "a");
  assert.deepEqual(bodyOf(dec).talk, ["a"]);
  assert.deepEqual(bodyOf(dec).gate, ["a"]); // caller back after decline without A pressing
  assert.equal(bodyOf(dec).hold, false);
  assert.equal(dec.call.parts.length, 1);
  assert.equal(dec.call.parts[0].ended_at, null);
  assert.ok(cmdTypes(dec).includes("cancelOffer"));
  // expiry before due stale; at due expires
  assert.deepEqual(onOfferExpired(off.call, { transferId: tid, now: T0 + OFFER_MS - 1 }), { ok: false, error: "stale" });
  const exp = tick(off.call, T0 + OFFER_MS);
  assert.equal(exp.ok, true);
  assert.equal(exp.call.transfer, null);
  assert.deepEqual(bodyOf(exp).talk, ["a"]);
  assert.deepEqual(bodyOf(exp).gate, ["a"]); // caller back after expiry
  // talk_first expiry -> held
  const offT = startOff(T0, { kind: "talk_first" });
  const expT = tick(offT.call, T0 + OFFER_MS);
  assert.equal(expT.call.state, "held");
  assert.equal(expT.call.agent_id, "a");
  assert.deepEqual(bodyOf(expT).talk, []);
  assert.deepEqual(bodyOf(expT).gate, []);
  assert.equal(bodyOf(expT).hold, true);
  // bring_in decline unchanged
  const bi = startBringIn(baseCall(T0), STAFF, { actorId: "a", agentId: "b", now: T0, presence: available(T0) });
  const dbi = onOfferDecline(bi.call, { agentId: "b", transferId: bi.call.transfer.id, now: T0 + 100 });
  assert.equal(dbi.call.transfer, null);
  assert.equal(dbi.call.state, "bridged");
  assert.deepEqual(relayWanted(dbi.call).talk, ["a"]);
  assert.deepEqual(relayWanted(dbi.call).gate, []); // A never left the caller
  assert.equal(dbi.call.parts.length, 1);
  // cancelTransfer by A: no gate marker, no part change
  const can = cancelTransfer(off.call, { actorId: "a", transferId: tid, now: T0 + 600 });
  assert.equal(can.ok, true);
  assert.equal(can.call.transfer, null);
  assert.deepEqual(bodyOf(can).talk, ["a"]);
  assert.deepEqual(bodyOf(can).gate, []); // A pressed Cancel
  assert.equal(can.call.parts[0].ended_at, null);
  const out = startOff(T0, { kind: "talk_first", target: { kind: "outside", id: "+15550199", label: "Oak" } });
  const canOut = cancelTransfer(out.call, { actorId: "a", transferId: out.call.transfer.id, now: T0 + 700 });
  assert.ok(canOut.commands.some((c) => c.t === "hangupOutside" && c.legId === out.call.transfer.outside_leg_id));
  assert.equal(canOut.call.transfer, null);
});

test("bring_in: join, part opens on user_live, B leaves, A leaves handing off to B", () => {
  const bi = startBringIn(baseCall(T0), STAFF, { actorId: "a", agentId: "b", now: T0, presence: available(T0) });
  const tid = bi.call.transfer.id;
  const acc = onOfferAnswer(bi.call, { agentId: "b", transferId: tid, socketConnected: false, now: T0 + 100 });
  assert.equal(acc.call.transfer.state, "accepting");
  const conn = onTargetConnected(acc.call, { agentId: "b", transferId: tid, now: T0 + 200 });
  assert.equal(conn.call.transfer, null);
  assert.equal(conn.call.state, "bridged");
  assert.equal(conn.call.joining.agentId, "b");
  assert.equal(lastPart(conn.call, "b"), undefined);
  const b = bodyOf(conn);
  assert.equal(b.hold, false);
  assert.deepEqual(b.talk, ["a", "b"]);
  const live = onRelayUserLive(conn.call, { userId: "b", now: T0 + 300 });
  assert.equal(live.call.joining, null);
  const B = lastPart(live.call, "b");
  assert.equal(B.role, "brought_in");
  assert.equal(B.ended_at, null);
  assert.equal(lastPart(live.call, "a").ended_at, null);
  // B leaves first
  const bLeft = leaveCall(live.call, { actorId: "b", now: T0 + 1000 });
  assert.equal(bLeft.ok, true);
  const B2 = lastPart(bLeft.call, "b");
  assert.equal(B2.end_reason, "left");
  assert.equal(B2.preset, "Joined to help");
  assert.equal(bLeft.call.agent_id, "a");
  assert.equal(bLeft.call.state, "bridged");
  assert.deepEqual(bodyOf(bLeft).talk, ["a"]);
  assert.equal(bodyOf(bLeft).hold, false);
  assert.equal(lastPart(bLeft.call, "a").ended_at, null);
  const wrapB = bLeft.commands.find((c) => c.t === "startWrapUp");
  assert.equal(wrapB.agentId, "b");
  assert.equal(wrapB.preset, "Joined to help");
  // A leaves first on a fresh live bring-in
  const ALeft = leaveCall(live.call, { actorId: "a", now: T0 + 1100 });
  assert.equal(ALeft.ok, true);
  const A = lastPart(ALeft.call, "a");
  assert.equal(A.end_reason, "handed_off");
  assert.equal(A.preset, "Passed to Bea");
  const B3 = lastPart(ALeft.call, "b");
  assert.equal(B3.ended_at, null);
  assert.equal(B3.became_owner_at, iso(T0 + 1100));
  assert.equal(ALeft.call.agent_id, "b");
  assert.equal(ALeft.call.state, "bridged");
  assert.deepEqual(bodyOf(ALeft).talk, ["b"]);
  assert.ok(ALeft.commands.some((c) => c.t === "closeBrowser" && c.agentId === "a" && c.reason === "left"));
  assert.ok(ALeft.commands.some((c) => c.t === "startWrapUp" && c.agentId === "a" && c.preset === "Passed to Bea"));
});

test("a joined supervisor leaves through supervision, not the transfer leave control", () => {
  const call = baseCall(T0);
  call.supervision = [
    {
      id: "sv_c_1",
      supervisor_id: "c",
      name: "Cal",
      mode: "join",
      target_id: "a",
      state: "active",
      started_at: iso(T0),
      socket: 7,
      joined_at: iso(T0 + 100),
      connected_at: iso(T0),
    },
  ];
  call.parts.push({
    id: "part_call1_2",
    seq: 2,
    agent_id: "c",
    name: "Cal",
    role: "joined_out_loud",
    started_at: iso(T0 + 100),
    ended_at: null,
    end_reason: null,
    preset: "Joined to help",
    outcome: null,
    recorded_at: null,
    became_owner_at: null,
  });
  assert.deepEqual(leaveCall(call, { actorId: "c", now: T0 + 200 }), {
    ok: false,
    error: "not_owner",
  });
});

test("a joined supervisor is never promoted when the owner leaves or is lost", () => {
  const call = baseCall(T0);
  call.supervision = [
    {
      id: "sv_c_1",
      supervisor_id: "c",
      name: "Cal",
      mode: "join",
      target_id: "a",
      state: "active",
      started_at: iso(T0),
      socket: 7,
      joined_at: iso(T0 + 100),
      connected_at: iso(T0),
    },
  ];
  call.parts.push({
    id: "part_call1_2",
    seq: 2,
    agent_id: "c",
    name: "Cal",
    role: "joined_out_loud",
    started_at: iso(T0 + 100),
    ended_at: null,
    end_reason: null,
    preset: "Joined to help",
    outcome: null,
    recorded_at: null,
    became_owner_at: null,
  });
  assert.deepEqual(leaveCall(call, { actorId: "a", now: T0 + 200 }), {
    ok: false,
    error: "not_ready",
  });
  const lost = onParticipantLost(call, { agentId: "a", now: T0 + 300 });
  assert.equal(lost.ok, true);
  assert.equal(lost.call.agent_id, null);
  assert.equal(lost.call.owner_lost_kind, "single");
  assert.equal(
    lost.call.owner_lost_candidates.some((candidate) => candidate.agentId === "c"),
    false,
  );
  assert.equal(lost.events.some((event) => event.type === "owner_changed"), false);
});

function outsideCall(now = T0, kind = "send_straight") {
  const r = startOff(now, { kind, target: { kind: "outside", id: "+15550199", label: "Oak Clinic" } });
  assert.equal(r.ok, true);
  return r;
}

test("outside send_straight: flags, 8s timer, first_sound -> outside_live, user_live closes A outside", () => {
  const start = outsideCall(T0, "send_straight");
  const leg = start.call.transfer.outside_leg_id;
  const tid = start.call.transfer.id;
  const con = onOutsideEvent(start.call, { legId: leg, event: "connected", now: T0 + 500 });
  assert.equal(con.ok, true);
  assert.equal(con.call.transfer.outside_connected, true);
  const ans = onOutsideEvent(con.call, { legId: leg, event: "answered", now: T0 + 1000 });
  assert.equal(ans.call.transfer.outside_answered, true);
  assert.equal(ans.call.transfer.answered_at, iso(T0 + 1000));
  // first sound at exactly 8s is refused; tick at 8s hangs up and returns caller to A
  assert.deepEqual(onOutsideEvent(ans.call, { legId: leg, event: "first_sound", now: T0 + 1000 + OUTSIDE_SOUND_MS }), { ok: false, error: "stale" });
  const early = tick(ans.call, T0 + 1000 + OUTSIDE_SOUND_MS - 1);
  assert.equal(early.ok, true);
  assert.equal(early.call.transfer.state, "dialing");
  assert.equal(early.commands.length, 0);
  const timedOut = tick(ans.call, T0 + 1000 + OUTSIDE_SOUND_MS);
  assert.equal(timedOut.call.transfer, null);
  assert.equal(timedOut.call.state, "bridged");
  assert.equal(timedOut.call.agent_id, "a");
  assert.deepEqual(bodyOf(timedOut).talk, ["a"]);
  assert.deepEqual(bodyOf(timedOut).gate, ["a"]); // caller back after failed outside attempt
  assert.equal(bodyOf(timedOut).hold, false);
  assert.ok(timedOut.commands.some((c) => c.t === "hangupOutside" && c.legId === leg));
  assert.equal(timedOut.call.parts.length, 1);
  assert.equal(timedOut.call.parts[0].ended_at, null);
  assert.ok(timedOut.notices.some((n) => n.to === "a"));
  // first_sound within 8s -> outside_live, owner null
  const sound = onOutsideEvent(ans.call, { legId: leg, event: "first_sound", now: T0 + 2000 });
  assert.equal(sound.ok, true);
  assert.equal(sound.call.state, "transferred");
  assert.equal(sound.call.agent_id, null);
  assert.equal(sound.call.transfer.state, "outside_live");
  assert.equal(sound.call.outside_live_at, iso(T0 + 2000));
  assert.deepEqual(bodyOf(sound).talk, ["@outside"]);
  assert.equal(bodyOf(sound).hold, false);
  // caller hangup before user_live still closes A call_ended
  const live = onRelayUserLive(sound.call, { userId: "@outside", transferId: tid, now: T0 + 2100 });
  const A = lastPart(live.call, "a");
  assert.equal(A.end_reason, "outside");
  assert.equal(A.preset, "Passed to Oak Clinic");
  assert.equal(live.call.transfer.state, "outside_live"); // kept for reap
  const wrap = live.commands.find((c) => c.t === "startWrapUp");
  assert.deepEqual(wrap, { t: "startWrapUp", agentId: "a", partId: A.id, preset: "Passed to Oak Clinic" });
  assert.ok(live.commands.some((c) => c.t === "closeBrowser" && c.agentId === "a" && c.reason === "left"));
  // duplicate ignored
  const dup = onRelayUserLive(live.call, { userId: "@outside", transferId: tid, now: T0 + 2200 });
  assert.deepEqual(dup.commands, []);
});

test("outside first_sound before answered webhook connects immediately and late answered is a no-op", () => {
  const s = outsideCall(T0, "send_straight");
  const leg = s.call.transfer.outside_leg_id;
  const sound = onOutsideEvent(s.call, { legId: leg, event: "first_sound", now: T0 + 700 });
  assert.equal(sound.ok, true);
  assert.equal(sound.call.state, "transferred");
  assert.equal(sound.call.agent_id, null);
  assert.equal(sound.call.transfer.state, "outside_live");
  assert.equal(sound.call.transfer.outside_answered, true);
  assert.equal(sound.call.transfer.answered_at, iso(T0 + 700));
  assert.equal(sound.call.transfer.outside_sound_at, iso(T0 + 700));
  assert.equal(sound.call.outside_live_at, iso(T0 + 700));
  assert.deepEqual(bodyOf(sound).talk, ["@outside"]);
  assert.equal(deadlinesFor(sound.call).some((d) => d.kind === "transfer_outside_sound"), false);
  const late = onOutsideEvent(sound.call, { legId: leg, event: "answered", now: T0 + 900 });
  assert.equal(late.ok, true);
  assert.deepEqual(late.commands, []);
  assert.equal(late.call.transfer.state, "outside_live");
  // talk_first: sound before answered starts consult, caller held
  const t = outsideCall(T0, "talk_first");
  const tleg = t.call.transfer.outside_leg_id;
  const ts = onOutsideEvent(t.call, { legId: tleg, event: "first_sound", now: T0 + 800 });
  assert.equal(ts.ok, true);
  assert.equal(ts.call.state, "transferring");
  assert.equal(ts.call.transfer.state, "consulting");
  assert.equal(ts.call.transfer.outside_answered, true);
  assert.deepEqual(bodyOf(ts).consult, ["a", "@outside"]);
  assert.equal(bodyOf(ts).hold, true);
  const tlate = onOutsideEvent(ts.call, { legId: tleg, event: "answered", now: T0 + 1000 });
  assert.equal(tlate.ok, true);
  assert.deepEqual(tlate.commands, []);
  assert.equal(tlate.call.transfer.state, "consulting");
  // sound at or after dial expiry is stale; the dial timer owns the timeout
  const x = outsideCall(T0, "send_straight");
  const xleg = x.call.transfer.outside_leg_id;
  assert.deepEqual(onOutsideEvent(x.call, { legId: xleg, event: "first_sound", now: T0 + OUTSIDE_ANSWER_MS }), { ok: false, error: "stale" });
});

test("outside talk_first: first_sound enters consult [A,@outside], sendNow outside_live, ended in consult -> held", () => {
  const start = outsideCall(T0, "talk_first");
  const leg = start.call.transfer.outside_leg_id;
  const ans = onOutsideEvent(start.call, { legId: leg, event: "answered", now: T0 + 1000 });
  const sound = onOutsideEvent(ans.call, { legId: leg, event: "first_sound", now: T0 + 1500 });
  assert.equal(sound.ok, true);
  assert.equal(sound.call.state, "transferring");
  assert.equal(sound.call.transfer.state, "consulting");
  assert.deepEqual(bodyOf(sound).consult, ["a", "@outside"]);
  assert.equal(bodyOf(sound).hold, true);
  assert.deepEqual(bodyOf(sound).talk, []);
  const back = goBack(sound.call, { actorId: "a", transferId: sound.call.transfer.id, now: T0 + 1600 });
  assert.equal(back.call.state, "bridged");
  assert.ok(back.commands.some((c) => c.t === "hangupOutside" && c.legId === leg));
  // outside ends during consult
  const ended = onOutsideEvent(sound.call, { legId: leg, event: "ended", now: T0 + 1700 });
  assert.equal(ended.call.state, "held");
  assert.equal(ended.call.agent_id, "a");
  assert.equal(ended.call.transfer, null);
  assert.deepEqual(bodyOf(ended).talk, []);
  assert.equal(bodyOf(ended).hold, true);
  assert.equal(ended.call.parts.length, 1);
  // sendNow outside from consult
  const sent = sendNow(sound.call, { actorId: "a", transferId: sound.call.transfer.id, now: T0 + 1800 });
  assert.equal(sent.call.agent_id, null);
  assert.equal(sent.call.state, "transferred");
  assert.equal(sent.call.transfer.state, "outside_live");
  assert.deepEqual(bodyOf(sent).talk, ["@outside"]);
  assert.equal(bodyOf(sent).hold, false);
  const live = onRelayUserLive(sent.call, { userId: "@outside", now: T0 + 1900 });
  assert.equal(lastPart(live.call, "a").end_reason, "outside");
  assert.equal(lastPart(live.call, "a").preset, "Passed to Oak Clinic");
});

test("outside ends before join: send_straight back to A, talk_first held, A part stays open; timer 8s for talk_first too", () => {
  const s = outsideCall(T0, "send_straight");
  const leg = s.call.transfer.outside_leg_id;
  const ended = onOutsideEvent(s.call, { legId: leg, event: "ended", now: T0 + 500 });
  assert.equal(ended.call.state, "bridged");
  assert.equal(ended.call.agent_id, "a");
  assert.equal(ended.call.transfer, null);
  assert.deepEqual(bodyOf(ended).talk, ["a"]);
  assert.deepEqual(bodyOf(ended).gate, ["a"]); // caller back after outside ended
  assert.equal(bodyOf(ended).hold, false);
  assert.equal(ended.call.parts[0].ended_at, null);
  assert.ok(ended.notices.some((n) => n.to === "a"));
  const t = outsideCall(T0, "talk_first");
  const tleg = t.call.transfer.outside_leg_id;
  const fail = onOutsideEvent(t.call, { legId: tleg, event: "failed", now: T0 + 400 });
  assert.equal(fail.call.state, "held");
  assert.equal(fail.call.transfer, null);
  assert.deepEqual(bodyOf(fail).talk, []);
  assert.equal(bodyOf(fail).hold, true);
  assert.ok(fail.commands.some((c) => c.t === "hangupOutside" && c.legId === tleg));
  assert.equal(fail.call.parts[0].ended_at, null);
  // talk_first timer
  const ta = onOutsideEvent(t.call, { legId: tleg, event: "answered", now: T0 + 1000 });
  const tto = tick(ta.call, T0 + 1000 + OUTSIDE_SOUND_MS);
  assert.equal(tto.call.state, "held");
  assert.equal(tto.call.transfer, null);
  assert.deepEqual(bodyOf(tto).talk, []);
  assert.equal(bodyOf(tto).hold, true);
});

test("outside_live ended ends call; reapOutside at 14000s+120s and legMissing; stale before", () => {
  const start = outsideCall(T0, "send_straight");
  const leg = start.call.transfer.outside_leg_id;
  const tid = start.call.transfer.id;
  const ans = onOutsideEvent(start.call, { legId: leg, event: "answered", now: T0 + 1000 });
  const sound = onOutsideEvent(ans.call, { legId: leg, event: "first_sound", now: T0 + 2000 });
  const live = onRelayUserLive(sound.call, { userId: "@outside", transferId: tid, now: T0 + 3000 });
  // reap before limit stale
  assert.deepEqual(reapOutside(live.call, { now: T0 + 2000 + OUTSIDE_REAP_MS - 1 }), { ok: false, error: "stale" });
  // tick just before limit+2m is a no-op
  const notYet = tick(live.call, T0 + 2000 + OUTSIDE_REAP_MS - 1);
  assert.equal(notYet.call.state, "transferred");
  const reaped = tick(live.call, T0 + 2000 + OUTSIDE_REAP_MS);
  assert.equal(reaped.call.state, "ended");
  assert.equal(reaped.call.transfer, null);
  assert.ok(reaped.commands.some((c) => c.t === "hangupCallerLeg"));
  assert.ok(reaped.commands.some((c) => c.t === "hangupOutside" && c.legId === leg));
  assert.equal(bodyOf(reaped).end, true);
  assert.equal(reaped.call.parts.length, 1); // A's only part already ended outside
  assert.equal(lastPart(reaped.call, "a").end_reason, "outside");
  // idempotent
  const again = tick(reaped.call, T0 + 2000 + OUTSIDE_REAP_MS + 1000);
  assert.deepEqual(again.commands, []);
  // ended event in outside_live ends call too
  const ended = onOutsideEvent(live.call, { legId: leg, event: "ended", now: T0 + 4000 });
  assert.equal(ended.call.state, "ended");
  assert.equal(bodyOf(ended).end, true);
  assert.ok(ended.commands.some((c) => c.t === "hangupCallerLeg"));
  // legMissing option reaps immediately
  const missing = reapOutside(live.call, { now: T0 + 3000, legMissing: true });
  assert.equal(missing.call.state, "ended");
  assert.ok(missing.commands.some((c) => c.t === "hangupOutside" && c.legId === leg));
  // caller hangup in outside_live: no open staff part, no wrap-up
  const caller = onCallerEnded(live.call, { now: T0 + 3500 });
  assert.equal(caller.call.state, "ended");
  assert.equal(caller.commands.some((c) => c.t === "startWrapUp"), false);
  assert.ok(caller.commands.some((c) => c.t === "hangupCallerLeg"));
  assert.ok(caller.commands.some((c) => c.t === "hangupOutside" && c.legId === leg));
});

test("caller hangs up during outside dialing closes A and hangs up O", () => {
  const start = outsideCall(T0, "send_straight");
  const leg = start.call.transfer.outside_leg_id;
  const ended = onCallerEnded(start.call, { now: T0 + 300 });
  assert.equal(ended.call.state, "ended");
  assert.ok(ended.commands.some((c) => c.t === "hangupOutside" && c.legId === leg));
  assert.ok(ended.commands.some((c) => c.t === "hangupCallerLeg"));
  assert.equal(endCmd(ended).end, true);
  assert.equal(lastPart(ended.call, "a").end_reason, "call_ended");
  assert.equal(lastPart(ended.call, "a").preset, null);
  assert.ok(ended.commands.some((c) => c.t === "startWrapUp" && c.agentId === "a" && c.preset === null));
});
function endCmd(r) {
  return r.commands.find((c) => c.t === "body").body;
}

function consultingCall(now, kind = "talk_first") {
  const off = startOff(now, { kind });
  const tid = off.call.transfer.id;
  const con = onTargetConnected(off.call, { agentId: "b", transferId: tid, now: now + 100 });
  assert.equal(con.call.transfer.state, "consulting");
  return con;
}

test("owner lost in consult with B: Take by B, A back resumes, take expiry to original line", () => {
  const base = consultingCall(T0);
  const tid = base.call.transfer.id;
  const lost = onParticipantLost(base.call, { agentId: "a", now: T0 + 2000 });
  assert.equal(lost.ok, true);
  assert.equal(lost.call.state, "transferring");
  assert.equal(lost.call.agent_id, null);
  assert.equal(lost.call.transfer.state, "owner_lost");
  assert.equal(lost.call.owner_lost_at, iso(T0 + 2000));
  assert.equal(bodyOf(lost).hold, true);
  assert.deepEqual(bodyOf(lost).talk, []);
  assert.equal(lastPart(lost.call, "a").end_reason, "dropped");
  assert.equal(lastPart(lost.call, "a").preset, null);
  assert.ok(lost.notices.some((n) => n.to === "b"));
  // A back before Take resumes consult on same part
  const back = onParticipantBack(lost.call, { agentId: "a", now: T0 + 3000 });
  assert.equal(back.ok, true);
  assert.equal(back.call.agent_id, "a");
  assert.equal(back.call.transfer.state, "consulting");
  assert.equal(back.call.owner_lost_at, null);
  assert.equal(lastPart(back.call, "a").ended_at, null);
  assert.equal(lastPart(back.call, "a").end_reason, null);
  assert.deepEqual(bodyOf(back).consult, ["a", "b"]);
  assert.equal(bodyOf(back).hold, true);
  // take by B
  const taken = takeCaller(lost.call, { actorId: "b", transferId: tid, now: T0 + 2500 });
  assert.equal(taken.ok, true);
  assert.equal(taken.call.agent_id, "b");
  assert.equal(taken.call.state, "bridged");
  assert.equal(taken.call.transfer, null);
  assert.equal(taken.call.owner_lost_at, null);
  assert.deepEqual(bodyOf(taken).talk, ["b"]);
  assert.deepEqual(bodyOf(taken).gate, ["b"]); // Take after private talk / owner lost
  assert.equal(bodyOf(taken).hold, false);
  const B = lastPart(taken.call, "b");
  assert.equal(B.role, "owner");
  assert.equal(B.ended_at, null);
  assert.equal(lastPart(taken.call, "a").end_reason, "dropped");
  assert.equal(lastPart(taken.call, "a").outcome, null);
  // A returns after Take: told B took the caller, no change
  const lateBack = onParticipantBack(taken.call, { agentId: "a", now: T0 + 3000 });
  assert.equal(lateBack.ok, true);
  assert.equal(lateBack.call.agent_id, "b");
  assert.ok(lateBack.notices.some((n) => n.to === "a"));
  // non-target cannot take
  assert.deepEqual(takeCaller(lost.call, { actorId: "c", transferId: tid, now: T0 + 2500 }), { ok: false, error: "not_owner" });
  // expiry at 45s -> queued original line always accepted
  assert.deepEqual(onTakeExpired(lost.call, { transferId: tid, now: T0 + 2000 + OWNER_LOST_MS - 1 }), { ok: false, error: "stale" });
  const exp = tick(lost.call, T0 + 2000 + OWNER_LOST_MS);
  assert.equal(exp.call.state, "queued");
  assert.equal(exp.call.agent_id, null);
  assert.equal(exp.call.transfer, null);
  assert.equal(exp.call.owner_lost_at, null);
  assert.equal(exp.call.queue_entered_at, iso(T0 - 10000));
  const lc = exp.commands.find((c) => c.t === "lineCheck");
  assert.deepEqual(lc, { t: "lineCheck", lineId: "line1", return: true, alwaysAccept: true });
  assert.equal(endCmd(exp).hold, true);
  assert.deepEqual(endCmd(exp).talk, []);
  const late = onParticipantBack(exp.call, { agentId: "a", now: T0 + 47000 });
  assert.equal(late.ok, true);
  assert.equal(late.call.state, "queued");
  assert.ok(late.notices.some((n) => n.to === "a"));
});

test("owner lost in outside consult hangs up O at once, 45s to line; A back returns to A gated", () => {
  const off = startOff(T0, { kind: "talk_first", target: { kind: "outside", id: "+15550199", label: "Oak" } });
  const leg = off.call.transfer.outside_leg_id;
  const tid = off.call.transfer.id;
  const ans = onOutsideEvent(off.call, { legId: leg, event: "answered", now: T0 + 500 });
  const con = onOutsideEvent(ans.call, { legId: leg, event: "first_sound", now: T0 + 900 });
  const lost = onParticipantLost(con.call, { agentId: "a", now: T0 + 1000 });
  assert.equal(lost.ok, true);
  assert.equal(lost.call.agent_id, null);
  assert.equal(lost.call.owner_lost_at, iso(T0 + 1000));
  assert.equal(lost.call.transfer.state, "owner_lost");
  assert.ok(lost.commands.some((c) => c.t === "hangupOutside" && c.legId === leg));
  assert.deepEqual(bodyOf(lost).talk, []);
  assert.equal(bodyOf(lost).hold, true);
  assert.equal(lastPart(lost.call, "a").end_reason, "dropped");
  // A back before Take -> caller back to A gated, O gone, part resumed
  const back = onParticipantBack(lost.call, { agentId: "a", now: T0 + 2000 });
  assert.equal(back.call.state, "bridged");
  assert.equal(back.call.agent_id, "a");
  assert.equal(back.call.transfer, null);
  assert.equal(back.call.owner_lost_at, null);
  assert.deepEqual(bodyOf(back).talk, ["a"]);
  assert.deepEqual(bodyOf(back).gate, ["a"]); // A back from outside consult leaves private talk
  assert.equal(bodyOf(back).hold, false);
  assert.equal(lastPart(back.call, "a").ended_at, null);
  // expiry goes to original line
  const exp = tick(lost.call, T0 + 1000 + OWNER_LOST_MS);
  assert.equal(exp.call.state, "queued");
  assert.ok(exp.commands.some((c) => c.t === "lineCheck" && c.return === true && c.alwaysAccept === true));
});

test("owner lost with no talk: 45s grace then line; A back before returns to same part", () => {
  const lost = onParticipantLost(baseCall(T0), { agentId: "a", now: T0 + 1000 });
  assert.equal(lost.call.state, "transferring");
  assert.equal(lost.call.agent_id, null);
  assert.equal(lost.call.transfer, null);
  assert.equal(lost.call.owner_lost_kind, "single");
  assert.equal(lost.call.owner_lost_at, iso(T0 + 1000));
  assert.equal(bodyOf(lost).hold, true);
  const back = onParticipantBack(lost.call, { agentId: "a", now: T0 + 3000 });
  assert.equal(back.call.state, "bridged");
  assert.equal(back.call.agent_id, "a");
  assert.equal(back.call.owner_lost_at, null);
  assert.equal(lastPart(back.call, "a").ended_at, null);
  assert.deepEqual(bodyOf(back).talk, ["a"]);
  assert.deepEqual(bodyOf(back).gate, ["a"]); // A back after owner lost without pressing
  const exp = tick(lost.call, T0 + 1000 + OWNER_LOST_MS);
  assert.equal(exp.call.state, "queued");
  assert.equal(exp.commands.find((c) => c.t === "lineCheck").alwaysAccept, true);
});

test("owner lost while send_straight offer kept: B answer completes, expiry/decline/45s returns line", () => {
  const off = startOff(T0, { kind: "send_straight" });
  const tid = off.call.transfer.id;
  const lost = onParticipantLost(off.call, { agentId: "a", now: T0 + 1000 });
  assert.equal(lost.call.agent_id, null);
  assert.equal(lost.call.transfer.state, "offering");
  assert.equal(lost.call.owner_lost_at, iso(T0 + 1000));
  assert.equal(lastPart(lost.call, "a").end_reason, "dropped");
  // B answers and connects -> owner B, cleared timer
  const ans = onOfferAnswer(lost.call, { agentId: "b", transferId: tid, socketConnected: true, now: T0 + 2000 });
  assert.equal(ans.ok, true);
  assert.equal(ans.call.agent_id, "b");
  assert.equal(ans.call.owner_lost_at, null);
  assert.equal(ans.call.state, "bridged");
  assert.deepEqual(bodyOf(ans).talk, ["b"]);
  // B declines after A lost -> return to line always accepted
  const dec = onOfferDecline(lost.call, { agentId: "b", transferId: tid, now: T0 + 2000 });
  assert.equal(dec.call.state, "queued");
  assert.ok(dec.commands.some((c) => c.t === "cancelOffer" && c.agentId === "b"));
  assert.ok(dec.commands.some((c) => c.t === "lineCheck" && c.return === true && c.alwaysAccept === true));
  // expiry at 25s (before 45s timer) -> line always accepted
  const exp = tick(lost.call, T0 + OFFER_MS);
  assert.equal(exp.call.state, "queued");
  assert.ok(exp.commands.some((c) => c.t === "lineCheck" && c.alwaysAccept === true));
  // 45s timer while offer still offering -> cancel + line
  const later = tick(lost.call, T0 + 1000 + OWNER_LOST_MS);
  assert.equal(later.call.state, "queued");
  assert.ok(later.commands.some((c) => c.t === "cancelOffer" && c.agentId === "b"));
  assert.ok(later.commands.some((c) => c.t === "lineCheck" && c.alwaysAccept === true));
});

test("owner lost while talk_first or bring_in offer: offer cancelled, 45s line", () => {
  for (const make of [
    () => startOff(T0, { kind: "talk_first" }),
    () => startBringIn(baseCall(T0), STAFF, { actorId: "a", agentId: "b", now: T0, presence: available(T0) }),
  ]) {
    const off = make();
    const lost = onParticipantLost(off.call, { agentId: "a", now: T0 + 1000 });
    assert.equal(lost.call.transfer, null);
    assert.equal(lost.call.agent_id, null);
    assert.equal(lost.call.owner_lost_at, iso(T0 + 1000));
    assert.ok(lost.commands.some((c) => c.t === "cancelOffer"));
    assert.equal(bodyOf(lost).hold, true);
    const exp = tick(lost.call, T0 + 1000 + OWNER_LOST_MS);
    assert.equal(exp.call.state, "queued");
  }
});

function bringInLive(now) {
  const bi = startBringIn(baseCall(now), STAFF, { actorId: "a", agentId: "b", now, presence: available(now) });
  const tid = bi.call.transfer.id;
  const con = onTargetConnected(bi.call, { agentId: "b", transferId: tid, now: now + 100 });
  const live = onRelayUserLive(con.call, { userId: "b", now: now + 200 });
  assert.equal(live.call.parts.length, 2);
  return live;
}

test("bring-in A lost while B live: B owner at once, same part, A dropped; B lost first closes B dropped and can rejoin new part", () => {
  const live = bringInLive(T0);
  const aLost = onParticipantLost(live.call, { agentId: "a", now: T0 + 1000 });
  assert.equal(aLost.call.agent_id, "b");
  assert.equal(aLost.call.state, "bridged");
  assert.equal(lastPart(aLost.call, "a").end_reason, "dropped");
  assert.equal(lastPart(aLost.call, "b").ended_at, null);
  assert.equal(lastPart(aLost.call, "b").became_owner_at, iso(T0 + 1000));
  assert.deepEqual(relayWanted(aLost.call).talk, ["b"]);
  assert.ok(aLost.notices.some((n) => n.to === "b"));
  // B lost first while A live
  const bLost = onParticipantLost(live.call, { agentId: "b", now: T0 + 1200 });
  assert.equal(bLost.call.agent_id, "a");
  assert.equal(bLost.call.state, "bridged");
  assert.equal(lastPart(bLost.call, "b").end_reason, "dropped");
  assert.equal(lastPart(bLost.call, "a").ended_at, null);
  assert.deepEqual(bodyOf(bLost).talk, ["a"]);
  // B back within 45s rejoin opens a NEW part and returns to talk
  const bBack = onParticipantBack(bLost.call, { agentId: "b", now: T0 + 3000 });
  assert.equal(bBack.ok, true);
  const Bparts = bBack.call.parts.filter((p) => p.agent_id === "b");
  assert.equal(Bparts.length, 2);
  assert.equal(Bparts[0].end_reason, "dropped");
  assert.equal(Bparts[1].ended_at, null);
  assert.deepEqual(bodyOf(bBack).talk, ["a", "b"]);
  assert.deepEqual(bodyOf(bBack).gate, []); // bring-in participant coming back is never gated
  // B back after 45s no rejoin
  const old = onParticipantBack(bLost.call, { agentId: "b", now: T0 + 1200 + 45001 });
  assert.equal(old.call.parts.filter((p) => p.agent_id === "b").length, 1);
});

test("both bring-in drop converge either order, one 45s timer; returner wins, second blocked, expiry line keeps wait", () => {
  const live = bringInLive(T0);
  // order 1: A lost then B lost
  const a1 = onParticipantLost(live.call, { agentId: "a", now: T0 + 1000 });
  assert.equal(a1.call.agent_id, "b");
  const b1 = onParticipantLost(a1.call, { agentId: "b", now: T0 + 1500 });
  assert.equal(b1.call.state, "transferring");
  assert.equal(b1.call.agent_id, null);
  assert.equal(b1.call.owner_lost_at, iso(T0 + 1500));
  assert.equal(b1.call.owner_lost_kind, "bring_in");
  assert.equal(bodyOf(b1).hold, true);
  assert.deepEqual(bodyOf(b1).talk, []);
  const dropped = b1.call.parts.filter((p) => p.ended_at != null && p.end_reason === "dropped");
  assert.equal(dropped.length, 2);
  // order 2: B lost then A lost
  const b0 = onParticipantLost(live.call, { agentId: "b", now: T0 + 1000 });
  const a0 = onParticipantLost(b0.call, { agentId: "a", now: T0 + 1600 });
  assert.equal(a0.call.owner_lost_kind, "bring_in");
  assert.equal(a0.call.owner_lost_at, iso(T0 + 1600));
  assert.equal(a0.call.parts.filter((p) => p.end_reason === "dropped").length, 2);
  // A back first within 45s owns, opens a new part, old stays dropped Not recorded
  const aBack = onParticipantBack(a0.call, { agentId: "a", now: T0 + 3000 });
  assert.equal(aBack.ok, true);
  assert.equal(aBack.call.agent_id, "a");
  assert.equal(aBack.call.state, "bridged");
  assert.equal(aBack.call.owner_lost_at, null);
  assert.deepEqual(bodyOf(aBack).talk, ["a"]);
  assert.equal(bodyOf(aBack).hold, false);
  const Aparts = aBack.call.parts.filter((p) => p.agent_id === "a");
  assert.equal(Aparts.length, 2);
  assert.equal(Aparts[0].end_reason, "dropped");
  assert.equal(Aparts[0].outcome, null);
  assert.equal(Aparts[1].ended_at, null);
  assert.equal(Aparts[1].role, "owner");
  // B back second gets notice, no owner change, no new part, one voice
  const bSecond = onParticipantBack(aBack.call, { agentId: "b", now: T0 + 3100 });
  assert.equal(bSecond.ok, true);
  assert.equal(bSecond.call.agent_id, "a");
  assert.deepEqual(bSecond.commands, []);
  assert.equal(bSecond.call.parts.filter((p) => p.agent_id === "b").length, 1);
  assert.ok(bSecond.notices.some((n) => n.to === "b" && /Ava/.test(n.text)));
  // B back first owns
  const bBack = onParticipantBack(a0.call, { agentId: "b", now: T0 + 3000 });
  assert.equal(bBack.call.agent_id, "b");
  assert.deepEqual(bodyOf(bBack).talk, ["b"]);
  const aSecond = onParticipantBack(bBack.call, { agentId: "a", now: T0 + 3100 });
  assert.ok(aSecond.notices.some((n) => n.to === "a"));
  // neither back: 45s line original queue always accepted
  assert.deepEqual(onParticipantBack(a0.call, { agentId: "a", now: T0 + 1600 + OWNER_LOST_MS }), { ok: false, error: "stale" });
  const exp = tick(a0.call, T0 + 1600 + OWNER_LOST_MS);
  assert.equal(exp.call.state, "queued");
  assert.equal(exp.call.agent_id, null);
  assert.equal(exp.call.queue_entered_at, iso(T0 - 10000));
  assert.deepEqual(exp.commands.find((c) => c.t === "lineCheck"), {
    t: "lineCheck", lineId: "line1", return: true, alwaysAccept: true,
  });
  assert.equal(endCmd(exp).hold, true);
  // caller hangup during owner_lost both dropped: no new wrap-up, dropped parts stay Not recorded
  const hung = onCallerEnded(a0.call, { now: T0 + 2000 });
  assert.equal(hung.call.state, "ended");
  assert.equal(hung.commands.some((c) => c.t === "startWrapUp"), false);
  assert.equal(lastPart(hung.call, "a").end_reason, "dropped");
  assert.equal(lastPart(hung.call, "b").end_reason, "dropped");
  assert.ok(hung.commands.some((c) => c.t === "hangupCallerLeg"));
});

test("line accept closes A preset and queues; refusal keeps A part; A lost line dialing always returns line", () => {
  const off = startOff(T0, {
    kind: "send_straight",
    target: { kind: "line", id: "line1", label: "Intake Line" },
  });
  const tid = off.call.transfer.id;
  const yes = onLineAnswer(off.call, { transferId: tid, accepted: true, now: T0 + 500 });
  assert.equal(yes.ok, true);
  assert.equal(yes.call.state, "queued");
  assert.equal(yes.call.agent_id, null);
  assert.equal(yes.call.transfer, null);
  assert.deepEqual(yes.call.avoid_agent_ids, ["a"]);
  const A = lastPart(yes.call, "a");
  assert.equal(A.end_reason, "line");
  assert.equal(A.preset, "Passed to Intake Line");
  assert.deepEqual(yes.commands.find((c) => c.t === "startWrapUp"), {
    t: "startWrapUp", agentId: "a", partId: A.id, preset: "Passed to Intake Line",
  });
  assert.ok(yes.commands.some((c) => c.t === "closeBrowser" && c.agentId === "a" && c.reason === "left"));
  assert.equal(endCmd(yes).hold, true);
  assert.equal(yes.call.parts.length, 1); // no line part
  const no = onLineAnswer(off.call, { transferId: tid, accepted: false, reason: "busy", now: T0 + 500 });
  assert.equal(no.call.state, "bridged");
  assert.equal(no.call.agent_id, "a");
  assert.equal(no.call.transfer, null);
  assert.equal(lastPart(no.call, "a").ended_at, null);
  assert.deepEqual(relayWanted(no.call).talk, ["a"]);
  assert.ok(no.notices.some((n) => n.to === "a" && /busy/.test(n.text)));
  // A lost during line dialing: yes accepted -> queued, A part dropped no preset/wrapup
  const lost = onParticipantLost(off.call, { agentId: "a", now: T0 + 1000 });
  assert.equal(lost.call.transfer.state, "dialing");
  assert.equal(lastPart(lost.call, "a").end_reason, "dropped");
  const lostYes = onLineAnswer(lost.call, { transferId: tid, accepted: true, now: T0 + 1500 });
  assert.equal(lostYes.call.state, "queued");
  assert.equal(lastPart(lostYes.call, "a").end_reason, "dropped");
  assert.equal(lastPart(lostYes.call, "a").preset, null);
  assert.equal(lostYes.commands.some((c) => c.t === "startWrapUp"), false);
  // no with A lost -> return line always accepted
  const lostNo = onLineAnswer(lost.call, { transferId: tid, accepted: false, reason: "closed", now: T0 + 1500 });
  assert.equal(lostNo.call.state, "queued");
  assert.deepEqual(lostNo.commands.find((c) => c.t === "lineCheck"), {
    t: "lineCheck", lineId: "line1", return: true, alwaysAccept: true,
  });
});

test("hangUp owner ends call, closes all open parts call_ended, starts wrap-up each, idempotent; non-owner refused", () => {
  const live = bringInLive(T0);
  assert.deepEqual(hangUp(live.call, { actorId: "b", now: T0 + 1000 }), { ok: false, error: "not_owner" });
  const hung = hangUp(live.call, { actorId: "a", now: T0 + 1000 });
  assert.equal(hung.ok, true);
  assert.equal(hung.call.state, "ended");
  assert.equal(hung.call.transfer, null);
  for (const p of hung.call.parts) {
    assert.equal(p.end_reason, "call_ended");
    assert.equal(p.preset, null);
    assert.equal(p.ended_at, iso(T0 + 1000));
  }
  assert.equal(hung.commands.some((c) => c.t === "startWrapUp" && c.agentId === "a"), true);
  assert.equal(hung.commands.some((c) => c.t === "startWrapUp" && c.agentId === "b"), true);
  assert.equal(hung.commands.some((c) => c.t === "hangupCallerLeg"), true);
  assert.equal(endCmd(hung).end, true);
  const again = hangUp(hung.call, { actorId: "a", now: T0 + 2000 });
  assert.deepEqual(again.commands, []);
  assert.deepEqual(again.call, hung.call);
});

test("caller hangs up mid-handover before user_live: only A part closes call_ended normal wrap-up", () => {
  const off = startOff(T0, { kind: "send_straight" });
  const tid = off.call.transfer.id;
  const conn = onTargetConnected(off.call, { agentId: "b", transferId: tid, now: T0 + 100 });
  assert.equal(conn.call.agent_id, "b"); // owner saved
  const ended = onCallerEnded(conn.call, { now: T0 + 200 });
  assert.equal(ended.call.state, "ended");
  assert.equal(ended.call.parts.length, 1);
  const A = lastPart(ended.call, "a");
  assert.equal(A.end_reason, "call_ended");
  assert.equal(A.preset, null);
  assert.equal(lastPart(ended.call, "b"), undefined);
  const wraps = ended.commands.filter((c) => c.t === "startWrapUp");
  assert.equal(wraps.length, 1);
  assert.equal(wraps[0].agentId, "a");
  assert.equal(wraps[0].preset, null);
  // caller hangs up after user_live: B part closes normal, A preset stays
  const live = onRelayUserLive(conn.call, { userId: "b", transferId: tid, now: T0 + 250 });
  const ended2 = onCallerEnded(live.call, { now: T0 + 500 });
  const B = lastPart(ended2.call, "b");
  assert.equal(B.end_reason, "call_ended");
  assert.equal(B.preset, null);
  assert.equal(lastPart(ended2.call, "a").preset, "Passed to Bea");
  const wraps2 = ended2.commands.filter((c) => c.t === "startWrapUp");
  assert.deepEqual(wraps2.map((w) => w.agentId), ["b"]);
});

test("relay confirm_timeout: handover target gated -> owner back to A, B closed not_live, no B part; A return gate notice only", () => {
  const off = startOff(T0, { kind: "talk_first" });
  const tid = off.call.transfer.id;
  const con = onTargetConnected(off.call, { agentId: "b", transferId: tid, now: T0 + 100 });
  const sent = sendNow(con.call, { actorId: "a", transferId: tid, now: T0 + 200 });
  const to = onRelayConfirmTimeout(sent.call, { userId: "b", transferId: tid, now: T0 + 1200 });
  assert.equal(to.ok, true);
  assert.equal(to.call.agent_id, "a");
  assert.equal(to.call.state, "bridged");
  assert.equal(to.call.transfer, null);
  assert.deepEqual(bodyOf(to).talk, ["a"]);
  assert.deepEqual(bodyOf(to).gate, ["a"]); // failed handover returns caller to A gated
  assert.equal(bodyOf(to).hold, false);
  assert.ok(to.commands.some((c) => c.t === "closeBrowser" && c.agentId === "b" && c.reason === "not_live"));
  assert.ok(to.notices.some((n) => n.to === "b"));
  assert.equal(to.call.parts.length, 1);
  assert.equal(lastPart(to.call, "b"), undefined);
  // A return gate
  const aGate = onRelayConfirmTimeout(to.call, { userId: "a", now: T0 + 1500 });
  assert.equal(aGate.ok, true);
  assert.deepEqual(aGate.commands, []);
  assert.ok(aGate.notices.some((n) => n.to === "a"));
  assert.deepEqual(aGate.call, to.call);
});

test("parts/outcomes: own part only, ended only, final result latest ended, disposition refresh, release+offer flag", () => {
  const off = startOff(T0, { kind: "send_straight" });
  const tid = off.call.transfer.id;
  const conn = onTargetConnected(off.call, { agentId: "b", transferId: tid, now: T0 + 100 });
  const live = onRelayUserLive(conn.call, { userId: "b", transferId: tid, now: T0 + 200 });
  const A = lastPart(live.call, "a");
  const B = lastPart(live.call, "b");
  // live part cannot be saved
  assert.deepEqual(savePartOutcome(live.call, { actorId: "b", partId: B.id, outcome: "Resolved", now: T0 + 300 }), { ok: false, error: "not_ended" });
  // another agent cannot edit A's part
  assert.deepEqual(savePartOutcome(live.call, { actorId: "b", partId: A.id, outcome: "Resolved", now: T0 + 300 }), { ok: false, error: "not_owner" });
  assert.deepEqual(savePartOutcome(live.call, { actorId: "a", partId: "part_nope", outcome: "x", now: T0 + 300 }), { ok: false, error: "stale" });
  assert.deepEqual(savePartOutcome(live.call, { actorId: "a", partId: A.id, outcome: "  ", now: T0 + 300 }), { ok: false, error: "not_ready" });
  // wrapUpFor picks oldest ended own unrecorded part with preset
  assert.deepEqual(wrapUpFor(live.call, "a"), {
    partId: A.id, preset: "Passed to Bea", startedAt: A.started_at, endedAt: A.ended_at, outcome: null,
  });
  assert.equal(wrapUpFor(live.call, "b"), null);
  const savedA = savePartOutcome(live.call, { actorId: "a", partId: A.id, outcome: "Passed to Bea", now: T0 + 400 });
  assert.equal(savedA.ok, true);
  assert.equal(savedA.call.disposition, "Passed to Bea");
  assert.equal(lastPart(savedA.call, "a").recorded_at, iso(T0 + 400));
  assert.equal(savedA.commands.some((c) => c.t === "releaseAgent" && c.agentId === "a" && c.offerQueued === true), true);
  assert.ok(savedA.events.some((e) => e.type === "part.outcome_saved" && e.partId === A.id));
  assert.ok(savedA.events.some((e) => e.type === "call.final_result_changed" && e.finalOutcome === "Passed to Bea"));
  assert.equal(wrapUpFor(savedA.call, "a"), null);
  // owner A can change own outcome later
  const changed = savePartOutcome(savedA.call, { actorId: "a", partId: A.id, outcome: "Resolved", now: T0 + 500 });
  assert.equal(changed.ok, true);
  assert.equal(changed.call.disposition, "Resolved");
  // call ends with B; B saves -> final B outcome; older A save never changes final
  const ended = onCallerEnded(live.call, { now: T0 + 600 });
  const B2 = lastPart(ended.call, "b");
  assert.equal(ended.call.disposition, "Not recorded"); // ties at end: owner B counts last, no outcome yet
  const saveB = savePartOutcome(ended.call, { actorId: "b", partId: B2.id, outcome: "Resolved B", now: T0 + 700 });
  assert.equal(saveB.call.disposition, "Resolved B");
  const saveA2 = savePartOutcome(saveB.call, { actorId: "a", partId: A.id, outcome: "Old A", now: T0 + 800 });
  assert.equal(saveA2.call.disposition, "Resolved B");
  assert.equal(lastPart(saveA2.call, "a").outcome, "Old A");
  assert.equal(lastPart(saveA2.call, "b").outcome, "Resolved B");
});

test("saving a part outcome keeps the wrap notes on the call", () => {
  const off = startOff(T0, {
    kind: "send_straight",
    target: { kind: "line", id: "line1", label: "Intake Line" },
  });
  const yes = onLineAnswer(off.call, {
    transferId: off.call.transfer.id,
    accepted: true,
    now: T0 + 500,
  });
  const part = lastPart(yes.call, "a");
  const saved = savePartOutcome(yes.call, {
    actorId: "a",
    partId: part.id,
    outcome: "Transferred",
    notes: "  Fictional follow-up  ",
    now: T0 + 600,
  });
  assert.equal(saved.ok, true);
  assert.equal(saved.call.wrap_notes, "Fictional follow-up");
  assert.equal(saved.call.parts[0].outcome, "Transferred");
});

test("one person having the caller twice: parts in order, final result latest part, older save never changes it", () => {
  // A -> B send_straight, B -> A send_straight back, call ends with A
  let r = startOff(T0, { kind: "send_straight" });
  let tid = r.call.transfer.id;
  r = onTargetConnected(r.call, { agentId: "b", transferId: tid, now: T0 + 100 });
  r = onRelayUserLive(r.call, { userId: "b", transferId: tid, now: T0 + 200 });
  assert.equal(r.call.agent_id, "b");
  const aPartId = lastPart(r.call, "a").id;
  r = savePartOutcome(r.call, { actorId: "a", partId: aPartId, outcome: "Resolved briefly", now: T0 + 500 });
  assert.equal(r.ok, true);
  const off2 = startTransfer(r.call, STAFF, {
    actorId: "b", kind: "send_straight", target: { kind: "agent", id: "a", label: "Ava" },
    now: T0 + 1000, presence: available(T0 + 1000),
  });
  assert.equal(off2.ok, true);
  tid = off2.call.transfer.id;
  let r2 = onTargetConnected(off2.call, { agentId: "a", transferId: tid, now: T0 + 1100 });
  r2 = onRelayUserLive(r2.call, { userId: "a", transferId: tid, now: T0 + 1200 });
  assert.equal(r2.call.agent_id, "a");
  const ended = onCallerEnded(r2.call, { now: T0 + 2000 });
  const parts = ended.call.parts;
  assert.equal(parts.length, 3);
  assert.deepEqual(parts.map((p) => p.agent_id), ["a", "b", "a"]);
  assert.deepEqual(parts.map((p) => p.seq), [1, 2, 3]);
  assert.equal(parts[0].preset, "Passed to Bea");
  assert.equal(parts[1].preset, "Passed to Ava");
  assert.equal(parts[2].end_reason, "call_ended");
  // final tie at end: owner at end is A (second part) -> highest seq & owner
  assert.equal(ended.call.disposition, "Not recorded");
  let saved = savePartOutcome(ended.call, { actorId: "a", partId: parts[2].id, outcome: "Resolved", now: T0 + 2100 });
  assert.equal(saved.call.disposition, "Resolved");
  saved = savePartOutcome(saved.call, { actorId: "b", partId: parts[1].id, outcome: "Passed to Ava", now: T0 + 2200 });
  assert.equal(saved.call.disposition, "Resolved");
  saved = savePartOutcome(saved.call, { actorId: "a", partId: parts[0].id, outcome: "Passed to Bea", now: T0 + 2300 });
  assert.equal(saved.call.disposition, "Resolved");
  assert.equal(saved.call.parts[0].outcome, "Passed to Bea");
  assert.equal(finalResult(saved.call), "Resolved");
  // wrapUpFor same person two ended parts saves oldest first, releases only after both
  const p = (id, seq, agent, ended, end_reason) => ({
    id, seq, agent_id: agent, name: agent === "a" ? "Ava" : "Bea", role: "owner",
    started_at: iso(T0), ended_at: iso(ended), end_reason, preset: null,
    outcome: null, recorded_at: null, became_owner_at: iso(T0),
  });
  const two = {
    id: "c2", state: "ended", agent_id: "a", disposition: "Not recorded",
    parts: [p("p1", 1, "a", T0, "handed_off"), p("p2", 2, "b", T0 + 1000, "handed_off"), p("p3", 3, "a", T0 + 2000, "call_ended")],
  };
  assert.equal(wrapUpFor(two, "a").partId, "p1");
  const s1 = savePartOutcome(two, { actorId: "a", partId: "p1", outcome: "P1", now: T0 + 2500 });
  assert.equal(s1.commands.find((c) => c.t === "releaseAgent").offerQueued, false);
  assert.equal(wrapUpFor(s1.call, "a").partId, "p3");
  const s2 = savePartOutcome(s1.call, { actorId: "a", partId: "p3", outcome: "P2", now: T0 + 2600 });
  assert.equal(s2.commands.find((c) => c.t === "releaseAgent").offerQueued, true);
  assert.equal(finalResult(s2.call), "P2");
});

test("finalResult with no parts keeps today's disposition; tie without call end uses highest seq", () => {
  const plain = { id: "c0", state: "ended", agent_id: "a", disposition: "Resolved legacy", parts: [] };
  assert.equal(finalResult(plain), "Resolved legacy");
  const call = {
    id: "c1", state: "bridged", agent_id: "b", disposition: null,
    parts: [
      { id: "p1", seq: 1, agent_id: "a", name: "Ava", role: "owner", ended_at: iso(T0), end_reason: "handed_off", preset: null, outcome: "One", recorded_at: iso(T0), became_owner_at: iso(T0) },
      { id: "p2", seq: 2, agent_id: "b", name: "Bea", role: "owner", ended_at: iso(T0), end_reason: "left", preset: null, outcome: "Two", recorded_at: iso(T0), became_owner_at: iso(T0) },
    ],
  };
  assert.equal(finalResult(call), "Two");
});

test("relayWanted table rows: hold, consult, handover, outside_live, bring-in, queued, ended; no v", () => {
  const base = baseCall(T0);
  assert.deepEqual(relayWanted(base), {
    hold: false, waiting: false, speaking: false, end: false, talk: ["a"], consult: [], gate: [], listen: [], coach: [], say: [], rec: null,
  });
  assert.equal("v" in relayControlForCall(base), false);
  const held = { ...base, state: "held" };
  assert.equal(relayWanted(held).hold, true);
  assert.deepEqual(relayWanted(held).talk, []);
  const off = startOff(T0, { kind: "talk_first" }).call;
  assert.equal(relayWanted(off).hold, true);
  assert.deepEqual(relayWanted(off).talk, []);
  const con = onTargetConnected(off, { agentId: "b", transferId: off.transfer.id, now: T0 + 100 }).call;
  assert.deepEqual(relayWanted(con).consult, ["a", "b"]);
  assert.equal(relayWanted(con).hold, true);
  assert.deepEqual(relayWanted(con).talk, []);
  const sent = sendNow(con, { actorId: "a", transferId: con.transfer.id, now: T0 + 200 }).call;
  assert.deepEqual(relayWanted(sent).talk, ["b"]);
  assert.equal(relayWanted(sent).hold, false);
  assert.deepEqual(relayWanted(sent).consult, []);
  const bi = bringInLive(T0).call;
  assert.deepEqual(relayWanted(bi).talk, ["a", "b"]);
  assert.equal(relayWanted(bi).hold, false);
  const queued = { ...base, state: "queued", agent_id: null };
  assert.equal(relayWanted(queued).hold, true);
  assert.deepEqual(relayWanted(queued).talk, []);
  // Waiting-in-line browser call: speaking follows caller speech and say clips.
  const waitingBase = {
    ...base, direction: "inbound", staff_audio: "browser", state: "queued", agent_id: null,
    caller_speech: { state: "none" },
  };
  assert.equal(relayWanted(waitingBase).waiting, true);
  assert.equal(relayWanted(waitingBase).speaking, false);
  assert.equal(relayWanted({ ...waitingBase, caller_speech: { state: "unknown" } }).speaking, true);
  assert.equal(relayWanted({ ...waitingBase, caller_speech: { state: "active" } }).speaking, true);
  assert.equal(relayWanted({ ...waitingBase, say_active: true }).speaking, true);
  assert.equal(relayWanted({ ...waitingBase, state: "agent_ringing" }).waiting, true);
  assert.equal(relayWanted({ ...waitingBase, state: "bridged", agent_id: "a" }).waiting, false);
  assert.equal(relayWanted({ ...waitingBase, state: "ended" }).waiting, false);
  assert.equal(relayWanted({ ...waitingBase, direction: "outbound" }).waiting, false);
  assert.equal(relayWanted({ ...waitingBase, staff_audio: "phone" }).waiting, false);
  const ended = onCallerEnded(bi, { now: T0 + 500 }).call;
  assert.equal(relayWanted(ended).end, true);
  assert.deepEqual(relayWanted(ended).talk, []);
  // say/rec pass through
  const withSay = { ...base, say: ["clip1"], rec: "rec1" };
  assert.deepEqual(relayWanted(withSay).say, ["clip1"]);
  assert.equal(relayWanted(withSay).rec, "rec1");
  // every generated body keeps strict invariants: no hold+talk, no talk/consult overlap, <=2 staff in talk
  const bodies = [base, held, off, con, sent, bi, queued, ended].map(relayWanted);
  for (const b of bodies) {
    assert.equal(b.hold && b.talk.length > 0, false);
    for (const id of b.talk) assert.equal(b.consult.includes(id), false);
    assert.ok(b.talk.filter((x) => x !== "@outside").length <= 2);
    assert.equal("v" in b, false);
  }
});

test("relayWanted merges active supervision entries and prunes talk/consult conflicts", () => {
  const sv = (id, supervisor_id, mode, target_id = null, state = "active") => ({
    id,
    supervisor_id,
    name: supervisor_id,
    mode,
    target_id,
    state,
    started_at: new Date(T0).toISOString(),
    socket: 1,
    joined_at: null,
    connected_at: new Date(T0).toISOString(),
  });
  const bi = bringInLive(T0).call;
  const c = {
    ...bi,
    supervision: [
      sv("sv_s", "s", "listen"),
      sv("sv_a", "a", "listen"), // in talk -> dropped
      sv("sv_start", "z", "listen", null, "starting"), // starting hears nothing
      sv("sv_k", "k", "coach", "a"),
      sv("sv_bad_by", "a", "coach", "b"), // by in talk -> dropped
      sv("sv_bad_to", "k", "coach", "ghost"), // duplicate by / no valid target
    ],
  };
  const b = relayWanted(c);
  assert.deepEqual(b.listen, ["s"]);
  assert.deepEqual(b.coach, [{ by: "k", to: ["a"] }]);
  // during consult A,B private talk: coach target in consult allowed, listener allowed
  const off = startOff(T0, { kind: "talk_first" }).call;
  const con = onTargetConnected(off, { agentId: "b", transferId: off.transfer.id, now: T0 + 100 }).call;
  const bc = relayWanted({
    ...con,
    supervision: [
      sv("sv_s", "s", "listen"),
      sv("sv_k", "k", "coach", "b"),
      sv("sv_b", "b", "coach", "a"),
    ],
  });
  assert.deepEqual(bc.listen, ["s"]);
  assert.deepEqual(bc.coach, [{ by: "k", to: ["b"] }]);
});

test("pure functions never mutate input call/parts", () => {
  const base = baseCall(T0);
  const snapshot = JSON.stringify(base);
  const off = startOff(T0);
  const tid = off.call.transfer.id;
  const r1 = onOfferAnswer(off.call, { agentId: "b", transferId: tid, socketConnected: true, now: T0 + 100 });
  onRelayUserLive(r1.call, { userId: "b", transferId: tid, now: T0 + 200 });
  hangUp(r1.call, { actorId: "b", now: T0 + 300 });
  tick(off.call, T0 + OFFER_MS + 1);
  leaveCall(base, { actorId: "c", now: T0 + 100 });
  assert.equal(JSON.stringify(base), snapshot);
  const offSnap = JSON.stringify(off.call);
  onOfferAnswer(off.call, { agentId: "b", transferId: tid, socketConnected: false, now: T0 + 100 });
  assert.equal(JSON.stringify(off.call), offSnap);
});

test("bring-in connected joining: A lost or leaves hands owner to B; B joins on user_live; B lost cancels safely", () => {
  const bi = startBringIn(baseCall(T0), STAFF, { actorId: "a", agentId: "b", now: T0, presence: available(T0) });
  const tid = bi.call.transfer.id;
  const con = onTargetConnected(bi.call, { agentId: "b", transferId: tid, now: T0 + 100 });
  assert.equal(con.call.joining.agentId, "b");
  assert.deepEqual(bodyOf(con).talk, ["a", "b"]);
  assert.deepEqual(bodyOf(con).gate, []); // bring-in is never gated
  // A socket lost while B connected: B owns at once, A part dropped
  const aLost = onParticipantLost(con.call, { agentId: "a", now: T0 + 1000 });
  assert.equal(aLost.ok, true);
  assert.equal(aLost.call.agent_id, "b");
  assert.equal(aLost.call.state, "bridged");
  assert.equal(aLost.call.joining.role, "owner");
  assert.equal(lastPart(aLost.call, "a").end_reason, "dropped");
  assert.deepEqual(bodyOf(aLost).talk, ["b"]);
  assert.deepEqual(bodyOf(aLost).gate, []);
  assert.ok(aLost.notices.some((n) => n.to === "b"));
  // B user_live opens the owner part
  const live = onRelayUserLive(aLost.call, { userId: "b", now: T0 + 1200 });
  assert.equal(live.call.joining, null);
  assert.equal(live.call.agent_id, "b");
  const B = lastPart(live.call, "b");
  assert.equal(B.role, "owner");
  assert.equal(B.ended_at, null);
  assert.equal(B.became_owner_at, iso(T0 + 1000));
  assert.equal(lastPart(live.call, "a").end_reason, "dropped");
  // promoted owner B lost before user_live -> safe owner_lost, 45s to line
  const bLost = onParticipantLost(aLost.call, { agentId: "b", now: T0 + 1500 });
  assert.equal(bLost.ok, true);
  assert.equal(bLost.call.agent_id, null);
  assert.equal(bLost.call.state, "transferring");
  assert.equal(bLost.call.owner_lost_at, iso(T0 + 1500));
  assert.equal(bLost.call.joining, null);
  assert.deepEqual(bodyOf(bLost).talk, []);
  assert.equal(bodyOf(bLost).hold, true);
  const exp = tick(bLost.call, T0 + 1500 + OWNER_LOST_MS);
  assert.equal(exp.call.state, "queued");
  assert.ok(exp.commands.some((c) => c.t === "lineCheck" && c.return === true));
  // A leaves while B connected joining: A handed off, B owner, B part opens on user_live
  const aLeft = leaveCall(con.call, { actorId: "a", now: T0 + 1100 });
  assert.equal(aLeft.ok, true);
  const A = lastPart(aLeft.call, "a");
  assert.equal(A.end_reason, "handed_off");
  assert.equal(A.preset, "Passed to Bea");
  assert.equal(aLeft.call.agent_id, "b");
  assert.equal(aLeft.call.joining.role, "owner");
  assert.equal(aLeft.call.joining.became_owner_at, iso(T0 + 1100));
  assert.deepEqual(bodyOf(aLeft).talk, ["b"]);
  const live2 = onRelayUserLive(aLeft.call, { userId: "b", now: T0 + 1200 });
  assert.equal(lastPart(live2.call, "b").role, "owner");
  assert.equal(lastPart(live2.call, "a").ended_at, iso(T0 + 1100));
  // promoted owner B cannot Leave while alone (Hang up is the end path)
  assert.deepEqual(leaveCall(aLeft.call, { actorId: "b", now: T0 + 1150 }), { ok: false, error: "not_ready" });
  // B socket lost while A live: join cancelled, A keeps caller, no B part, A not gated
  const bGone = onParticipantLost(con.call, { agentId: "b", now: T0 + 1200 });
  assert.equal(bGone.call.joining, null);
  assert.equal(bGone.call.agent_id, "a");
  assert.equal(bGone.call.state, "bridged");
  assert.deepEqual(bodyOf(bGone).talk, ["a"]);
  assert.deepEqual(bodyOf(bGone).gate, []);
  assert.equal(lastPart(bGone.call, "b"), undefined);
  assert.ok(bGone.commands.some((c) => c.t === "closeBrowser" && c.agentId === "b" && c.reason === "not_live"));
  assert.ok(bGone.notices.some((n) => n.to === "a"));
  // B leaves while joining under A: A keeps caller, no B part
  const bLeft = leaveCall(con.call, { actorId: "b", now: T0 + 1000 });
  assert.equal(bLeft.ok, true);
  assert.equal(bLeft.call.agent_id, "a");
  assert.equal(bLeft.call.joining, null);
  assert.deepEqual(bodyOf(bLeft).talk, ["a"]);
  assert.ok(bLeft.commands.some((c) => c.t === "closeBrowser" && c.agentId === "b" && c.reason === "left"));
});

test("gate list: only newly audible staff (private-talk leave or caller-back), never Answer/bring-in/cancel; leaving talk forgets", () => {
  // Answer send_straight handover: no gate
  const off = startOff(T0, { kind: "send_straight" });
  const tid = off.call.transfer.id;
  assert.deepEqual(relayWanted(off.call).gate, []);
  const conn = onTargetConnected(off.call, { agentId: "b", transferId: tid, now: T0 + 100 });
  assert.deepEqual(bodyOf(conn).talk, ["b"]);
  assert.deepEqual(bodyOf(conn).gate, []);
  const live = onRelayUserLive(conn.call, { userId: "b", transferId: tid, now: T0 + 200 });
  assert.deepEqual(relayWanted(live.call).gate, []);
  // decline returns A gated; repeat relayWanted keeps gate; user_live clears it
  const dec = onOfferDecline(off.call, { agentId: "b", transferId: tid, now: T0 + 300 });
  assert.deepEqual(bodyOf(dec).gate, ["a"]);
  assert.deepEqual(relayWanted(dec.call).gate, ["a"]);
  const aLive = onRelayUserLive(dec.call, { userId: "a", now: T0 + 400 });
  assert.deepEqual(relayWanted(aLive.call).gate, []);
  // A pushes confirm_timeout on return gate: notice only, caller hold stays gated
  const retry = onRelayConfirmTimeout(dec.call, { userId: "a", now: T0 + 500 });
  assert.deepEqual(retry.commands, []);
  assert.ok(retry.notices.some((n) => n.to === "a"));
  assert.deepEqual(relayWanted(retry.call).gate, ["a"]);
  // leaving talk (starting another transfer) forgets the gate marker
  const off2 = startOff(T0, { kind: "talk_first" });
  const con2 = onTargetConnected(off2.call, { agentId: "b", transferId: off2.call.transfer.id, now: T0 + 100 });
  const back = goBack(con2.call, { actorId: "a", transferId: con2.call.transfer.id, now: T0 + 200 });
  assert.deepEqual(bodyOf(back).gate, ["a"]);
  const ag = startTransfer(back.call, STAFF, {
    actorId: "a", kind: "talk_first", target: { kind: "agent", id: "b", label: "Bea" },
    now: T0 + 300, presence: available(T0 + 300),
  });
  assert.equal(ag.ok, true);
  assert.equal(ag.call.state, "transferring");
  assert.deepEqual(bodyOf(ag).talk, []);
  assert.deepEqual(bodyOf(ag).gate, []);
  // bring-in returns/rejoins never gated
  const liveBI = bringInLive(T0);
  const aLost = onParticipantLost(liveBI.call, { agentId: "a", now: T0 + 1000 });
  assert.deepEqual(relayWanted(aLost.call).gate, []);
  const bLost = onParticipantLost(aLost.call, { agentId: "b", now: T0 + 1200 });
  const aBack = onParticipantBack(bLost.call, { agentId: "a", now: T0 + 2000 });
  assert.deepEqual(bodyOf(aBack).gate, []);
  // outside send straight never gates a staff id
  const out = outsideCall(T0, "send_straight");
  const leg = out.call.transfer.outside_leg_id;
  const sound = onOutsideEvent(
    onOutsideEvent(out.call, { legId: leg, event: "answered", now: T0 + 100 }).call,
    { legId: leg, event: "first_sound", now: T0 + 200 },
  );
  assert.deepEqual(bodyOf(sound).talk, ["@outside"]);
  assert.deepEqual(bodyOf(sound).gate, []);
});

test("edge losses: send_straight accepting A back cancels B; handover timeout with A gone enters 45s grace", () => {
  const off = startOff(T0, { kind: "send_straight" });
  const tid = off.call.transfer.id;
  const acc = onOfferAnswer(off.call, { agentId: "b", transferId: tid, socketConnected: false, now: T0 + 100 });
  assert.equal(acc.call.transfer.state, "accepting");
  const lostA = onParticipantLost(acc.call, { agentId: "a", now: T0 + 200 });
  assert.equal(lostA.call.agent_id, null);
  assert.equal(lostA.call.transfer.state, "accepting");
  assert.equal(lostA.call.owner_lost_kind, "offer");
  assert.equal(relayWanted(lostA.call).hold, true);
  // A back cancels the accepted offer, closes B and gates A
  const backA = onParticipantBack(lostA.call, { agentId: "a", now: T0 + 300 });
  assert.equal(backA.ok, true);
  assert.equal(backA.call.state, "bridged");
  assert.equal(backA.call.agent_id, "a");
  assert.equal(backA.call.transfer, null);
  assert.deepEqual(bodyOf(backA).talk, ["a"]);
  assert.deepEqual(bodyOf(backA).gate, ["a"]);
  assert.ok(backA.commands.some((c) => c.t === "cancelOffer" && c.agentId === "b"));
  assert.ok(backA.commands.some((c) => c.t === "closeBrowser" && c.agentId === "b" && c.reason === "not_live"));
  assert.equal(lastPart(backA.call, "a").ended_at, null);
  // send_straight connected handover pending: A lost, then B confirm_timeout
  const conn = onTargetConnected(off.call, { agentId: "b", transferId: tid, now: T0 + 200 });
  const aGone = onParticipantLost(conn.call, { agentId: "a", now: T0 + 300 });
  assert.equal(aGone.call.agent_id, "b");
  assert.equal(lastPart(aGone.call, "a").end_reason, "dropped");
  const timeout = onRelayConfirmTimeout(aGone.call, { userId: "b", transferId: tid, now: T0 + 400 });
  assert.equal(timeout.ok, true);
  assert.equal(timeout.call.agent_id, null);
  assert.equal(timeout.call.state, "transferring");
  assert.equal(timeout.call.transfer, null);
  assert.equal(timeout.call.owner_lost_at, iso(T0 + 400));
  assert.equal(timeout.call.owner_lost_kind, "single");
  assert.equal(bodyOf(timeout).hold, true);
  assert.ok(timeout.commands.some((c) => c.t === "closeBrowser" && c.agentId === "b" && c.reason === "not_live"));
  const exp = tick(timeout.call, T0 + 400 + OWNER_LOST_MS);
  assert.equal(exp.call.state, "queued");
  assert.ok(exp.commands.some((c) => c.t === "lineCheck" && c.alwaysAccept === true));
});

test("caller hangup during owner_lost consult closes B browser and starts no new wrap-up", () => {
  const base = consultingCall(T0);
  const lost = onParticipantLost(base.call, { agentId: "a", now: T0 + 1000 });
  assert.equal(lost.call.transfer.state, "owner_lost");
  const ended = onCallerEnded(lost.call, { now: T0 + 1500 });
  assert.equal(ended.call.state, "ended");
  assert.equal(ended.call.transfer, null);
  assert.equal(ended.commands.some((c) => c.t === "startWrapUp"), false);
  assert.ok(ended.commands.some((c) => c.t === "closeBrowser" && c.agentId === "b" && c.reason === "not_live"));
  assert.ok(ended.commands.some((c) => c.t === "hangupCallerLeg"));
  assert.equal(endCmd(ended).end, true);
  assert.equal(lastPart(ended.call, "a").end_reason, "dropped");
  assert.equal(lastPart(ended.call, "b"), undefined);
});

test("tick accepts {now} and handles multiple due deadlines; save after ended works", () => {
  const off = startOff(T0, { kind: "talk_first" });
  const r = tick(off.call, { now: T0 + OFFER_MS });
  assert.equal(r.ok, true);
  assert.equal(r.call.state, "held");
  const live = bringInLive(T0).call;
  const ended = onCallerEnded(live, { now: T0 + 500 }).call;
  const p = ended.parts[0];
  const saved = savePartOutcome(ended, { actorId: "a", partId: p.id, outcome: "Done", now: T0 + 600 });
  assert.equal(saved.ok, true);
  assert.equal(saved.call.state, "ended");
  assert.equal(saved.call.parts[0].outcome, "Done");
});

test("accepting sound never connects: 10s returns caller to A for all three kinds; sender may cancel accepting", () => {
  // send_straight accepting: caller gated back to A
  const ss = startOff(T0, { kind: "send_straight" });
  const ssId = ss.call.transfer.id;
  const ssAcc = onOfferAnswer(ss.call, { agentId: "b", transferId: ssId, socketConnected: false, now: T0 + 1000 });
  assert.equal(ssAcc.call.transfer.state, "accepting");
  assert.equal(ssAcc.call.transfer.expires_at, iso(T0 + 1000 + ACCEPT_MS));
  const ssEarly = tick(ssAcc.call, T0 + 1000 + ACCEPT_MS - 1);
  assert.equal(ssEarly.call.transfer.state, "accepting");
  const ssDue = tick(ssAcc.call, T0 + 1000 + ACCEPT_MS);
  assert.equal(ssDue.call.transfer, null);
  assert.equal(ssDue.call.state, "bridged");
  assert.equal(ssDue.call.agent_id, "a");
  assert.deepEqual(bodyOf(ssDue).talk, ["a"]);
  assert.deepEqual(bodyOf(ssDue).gate, ["a"]);
  assert.equal(ssDue.call.parts.length, 1);
  assert.equal(ssDue.call.parts[0].ended_at, null);
  assert.ok(ssDue.commands.some((c) => (c.t === "closeBrowser" && c.agentId === "b") || (c.t === "cancelOffer" && c.agentId === "b")));
  assert.ok(ssDue.notices.some((n) => n.to === "a"));
  assert.ok(ssDue.events.some((e) => e.type === "transfer.ended" && e.transferId === ssId));

  // talk_first accepting: caller back to plain hold (same as declined talk_first)
  const tf = startOff(T0, { kind: "talk_first" });
  const tfId = tf.call.transfer.id;
  const tfAcc = onOfferAnswer(tf.call, { agentId: "b", transferId: tfId, socketConnected: false, now: T0 + 1000 });
  assert.equal(tfAcc.call.transfer.expires_at, iso(T0 + 1000 + ACCEPT_MS));
  const tfDue = tick(tfAcc.call, T0 + 1000 + ACCEPT_MS);
  assert.equal(tfDue.call.transfer, null);
  assert.equal(tfDue.call.state, "held");
  assert.equal(tfDue.call.agent_id, "a");
  assert.deepEqual(bodyOf(tfDue).talk, []);
  assert.equal(bodyOf(tfDue).hold, true);
  assert.equal(tfDue.call.parts[0].ended_at, null);

  // bring_in accepting: caller stays with A, B cancelled, no gate
  const bi = startBringIn(baseCall(T0), STAFF, { actorId: "a", agentId: "b", now: T0, presence: available(T0) });
  const biId = bi.call.transfer.id;
  const biAcc = onOfferAnswer(bi.call, { agentId: "b", transferId: biId, socketConnected: false, now: T0 + 1000 });
  assert.equal(biAcc.call.transfer.state, "accepting");
  assert.equal(biAcc.call.transfer.expires_at, iso(T0 + 1000 + ACCEPT_MS));
  const biDue = tick(biAcc.call, T0 + 1000 + ACCEPT_MS);
  assert.equal(biDue.call.transfer, null);
  assert.equal(biDue.call.state, "bridged");
  assert.equal(biDue.call.agent_id, "a");
  assert.deepEqual(bodyOf(biDue).talk, ["a"]);
  assert.deepEqual(bodyOf(biDue).gate, []);
  assert.equal(biDue.call.parts.length, 1);

  // sender may cancel while accepting, all three kinds; no gate because sender pressed
  for (const make of [
    () => startOff(T0, { kind: "send_straight" }),
    () => startOff(T0, { kind: "talk_first" }),
    () => startBringIn(baseCall(T0), STAFF, { actorId: "a", agentId: "b", now: T0, presence: available(T0) }),
  ]) {
    const off = make();
    const tid = off.call.transfer.id;
    const acc = onOfferAnswer(off.call, { agentId: "b", transferId: tid, socketConnected: false, now: T0 + 1000 });
    assert.equal(acc.call.transfer.state, "accepting");
    const can = cancelTransfer(acc.call, { actorId: "a", transferId: tid, now: T0 + 2000 });
    assert.equal(can.ok, true);
    assert.equal(can.call.transfer, null);
    assert.equal(can.call.state, "bridged");
    assert.equal(can.call.agent_id, "a");
    assert.deepEqual(bodyOf(can).talk, ["a"]);
    assert.deepEqual(bodyOf(can).gate, []);
    assert.equal(bodyOf(can).hold, false);
    assert.equal(can.call.parts.length, 1);
    assert.equal(can.call.parts[0].ended_at, null);
  }
});

test("outside never reports answered, failed or ended: 45s after dial returns caller to A; answered arms 8s sound timer", () => {
  const s = startOff(T0, { kind: "send_straight", target: { kind: "outside", id: "+15550199", label: "Oak" } });
  const leg = s.call.transfer.outside_leg_id;
  assert.equal(s.call.transfer.expires_at, iso(T0 + OUTSIDE_ANSWER_MS));
  const early = tick(s.call, T0 + OUTSIDE_ANSWER_MS - 1);
  assert.equal(early.call.transfer.state, "dialing");
  assert.equal(early.commands.length, 0);
  const due = tick(s.call, T0 + OUTSIDE_ANSWER_MS);
  assert.equal(due.call.transfer, null);
  assert.equal(due.call.state, "bridged");
  assert.equal(due.call.agent_id, "a");
  assert.deepEqual(bodyOf(due).talk, ["a"]);
  assert.deepEqual(bodyOf(due).gate, ["a"]);
  assert.equal(bodyOf(due).hold, false);
  assert.ok(due.commands.some((c) => c.t === "hangupOutside" && c.legId === leg));
  assert.ok(due.notices.some((n) => n.to === "a"));
  assert.ok(due.events.some((e) => e.type === "transfer.ended"));
  assert.equal(due.call.parts[0].ended_at, null);

  const t = startOff(T0, { kind: "talk_first", target: { kind: "outside", id: "+15550199", label: "Oak" } });
  const tleg = t.call.transfer.outside_leg_id;
  const tdue = tick(t.call, T0 + OUTSIDE_ANSWER_MS);
  assert.equal(tdue.call.transfer, null);
  assert.equal(tdue.call.state, "held");
  assert.equal(tdue.call.agent_id, "a");
  assert.deepEqual(bodyOf(tdue).talk, []);
  assert.equal(bodyOf(tdue).hold, true);
  assert.ok(tdue.commands.some((c) => c.t === "hangupOutside" && c.legId === tleg));

  // answered before the dial deadline replaces it with the 8s sound deadline
  const ans = onOutsideEvent(s.call, { legId: leg, event: "answered", now: T0 + 1000 });
  assert.equal(ans.call.transfer.expires_at, iso(T0 + 1000 + OUTSIDE_SOUND_MS));
  const lateAns = onOutsideEvent(s.call, { legId: leg, event: "answered", now: T0 + OUTSIDE_ANSWER_MS });
  assert.equal(lateAns.ok, false);
});

test("line never replies: 10s returns caller to A straight; owner lost keeps 45s grace", () => {
  const s = startOff(T0, { kind: "send_straight", target: { kind: "line", id: "line1", label: "Intake Line" } });
  const tid = s.call.transfer.id;
  assert.equal(s.call.transfer.expires_at, iso(T0 + LINE_REPLY_MS));
  const early = tick(s.call, T0 + LINE_REPLY_MS - 1);
  assert.equal(early.call.transfer.state, "dialing");
  const due = tick(s.call, T0 + LINE_REPLY_MS);
  assert.equal(due.call.transfer, null);
  assert.equal(due.call.state, "bridged");
  assert.equal(due.call.agent_id, "a");
  assert.deepEqual(bodyOf(due).talk, ["a"]);
  assert.deepEqual(bodyOf(due).gate, []);
  assert.equal(bodyOf(due).hold, false);
  assert.ok(due.notices.some((n) => n.to === "a"));
  assert.ok(due.events.some((e) => e.type === "transfer.ended" && e.transferId === tid));
  assert.equal(due.call.parts[0].ended_at, null);
  assert.deepEqual(onLineAnswer(s.call, { transferId: tid, accepted: false, reason: "busy", now: T0 + LINE_REPLY_MS }), { ok: false, error: "stale" });

  // A lost while line dialing: owner_lost 45s grace is not cut short by line timeout
  const lost = onParticipantLost(s.call, { agentId: "a", now: T0 + 1000 });
  assert.equal(lost.call.owner_lost_kind, "line");
  const still = tick(lost.call, T0 + 1000 + LINE_REPLY_MS);
  assert.equal(still.call.state, "transferring");
  assert.equal(still.call.owner_lost_at, iso(T0 + 1000));
  const exp = tick(lost.call, T0 + 1000 + OWNER_LOST_MS);
  assert.equal(exp.call.state, "queued");
  assert.ok(exp.commands.some((c) => c.t === "lineCheck" && c.return === true && c.alwaysAccept === true));
});

test("handover waiting for user_live: 10s deadline returns caller to A gated for send_straight and talk_first sendNow", () => {
  // send_straight connected handover (no gate, so no confirm_timeout)
  const ss = startOff(T0, { kind: "send_straight" });
  const ssId = ss.call.transfer.id;
  const ssConn = onTargetConnected(ss.call, { agentId: "b", transferId: ssId, now: T0 + 1000 });
  assert.equal(ssConn.call.agent_id, "b");
  assert.equal(ssConn.call.transfer.state, "accepting");
  assert.equal(ssConn.call.transfer.expires_at, iso(T0 + 1000 + HANDOVER_MS));
  const ssEarly = tick(ssConn.call, T0 + 1000 + HANDOVER_MS - 1);
  assert.equal(ssEarly.call.agent_id, "b");
  const ssDue = tick(ssConn.call, T0 + 1000 + HANDOVER_MS);
  assert.equal(ssDue.call.transfer, null);
  assert.equal(ssDue.call.agent_id, "a");
  assert.equal(ssDue.call.state, "bridged");
  assert.deepEqual(bodyOf(ssDue).talk, ["a"]);
  assert.deepEqual(bodyOf(ssDue).gate, ["a"]);
  assert.ok(ssDue.commands.some((c) => c.t === "closeBrowser" && c.agentId === "b" && c.reason === "not_live"));
  assert.ok(ssDue.notices.some((n) => n.to === "b"));
  assert.equal(ssDue.call.parts.length, 1);
  assert.equal(lastPart(ssDue.call, "b"), undefined);
  assert.ok(ssDue.events.some((e) => e.type === "transfer.ended" && e.transferId === ssId));

  // talk_first sendNow handover
  const tf = startOff(T0, { kind: "talk_first" });
  const tfId = tf.call.transfer.id;
  const tfCon = onTargetConnected(tf.call, { agentId: "b", transferId: tfId, now: T0 + 100 });
  const tfSent = sendNow(tfCon.call, { actorId: "a", transferId: tfId, now: T0 + 200 });
  assert.equal(tfSent.call.agent_id, "b");
  assert.equal(tfSent.call.transfer.expires_at, iso(T0 + 200 + HANDOVER_MS));
  const tfDue = tick(tfSent.call, T0 + 200 + HANDOVER_MS);
  assert.equal(tfDue.call.transfer, null);
  assert.equal(tfDue.call.agent_id, "a");
  assert.equal(tfDue.call.state, "bridged");
  assert.deepEqual(bodyOf(tfDue).gate, ["a"]);
  assert.ok(tfDue.commands.some((c) => c.t === "closeBrowser" && c.agentId === "b" && c.reason === "not_live"));

  // handover timeout with sender gone: falls into the 45s owner-lost grace, then line
  const lostA = onParticipantLost(ssConn.call, { agentId: "a", now: T0 + 1100 });
  assert.equal(lostA.call.agent_id, "b");
  const dueGone = tick(lostA.call, T0 + 1000 + HANDOVER_MS);
  assert.equal(dueGone.call.agent_id, null);
  assert.equal(dueGone.call.owner_lost_at, iso(T0 + 1000 + HANDOVER_MS));
  const expGone = tick(dueGone.call, T0 + 1000 + HANDOVER_MS + OWNER_LOST_MS);
  assert.equal(expGone.call.state, "queued");
});

test("owner lost of every kind has a 45s backstop to the line", () => {
  const cases = [];
  {
    const c = onParticipantLost(baseCall(T0), { agentId: "a", now: T0 + 1000 }).call;
    cases.push(["single", c]);
  }
  {
    const off = startOff(T0, { kind: "send_straight" });
    cases.push(["offer", onParticipantLost(off.call, { agentId: "a", now: T0 + 1000 }).call]);
  }
  {
    const con = consultingCall(T0);
    cases.push(["take", onParticipantLost(con.call, { agentId: "a", now: T0 + 1000 }).call]);
  }
  {
    const off = startOff(T0, { kind: "talk_first", target: { kind: "outside", id: "+15550199", label: "Oak" } });
    const leg = off.call.transfer.outside_leg_id;
    const ans = onOutsideEvent(off.call, { legId: leg, event: "answered", now: T0 + 100 });
    const con = onOutsideEvent(ans.call, { legId: leg, event: "first_sound", now: T0 + 200 });
    cases.push(["outside_take", onParticipantLost(con.call, { agentId: "a", now: T0 + 1000 }).call]);
  }
  {
    const off = startOff(T0, { kind: "send_straight", target: { kind: "line", id: "line1", label: "Intake Line" } });
    cases.push(["line", onParticipantLost(off.call, { agentId: "a", now: T0 + 1000 }).call]);
  }
  {
    const live = bringInLive(T0).call;
    const a1 = onParticipantLost(live, { agentId: "a", now: T0 + 1000 }).call;
    const b1 = onParticipantLost(a1, { agentId: "b", now: T0 + 1500 }).call;
    cases.push(["bring_in", b1]);
  }
  for (const [kind, started] of cases) {
    assert.equal(started.owner_lost_kind, kind, `kind ${kind}`);
    assert.ok(started.owner_lost_at, `kind ${kind} has owner_lost_at`);
    const at = msOfIso(started.owner_lost_at);
    const notYet = tick(started, at + 1);
    assert.equal(notYet.ok, true);
    assert.notEqual(notYet.call.state, "queued", `kind ${kind} not expired early`);
    const done = tick(started, at + OWNER_LOST_MS);
    assert.equal(done.call.state, "queued", `kind ${kind} returns to line at 45s`);
    assert.ok(done.commands.some((c) => c.t === "lineCheck" && c.return === true && c.alwaysAccept === true), `kind ${kind} lineCheck`);
    assert.equal(endCmd(done).hold, true);
  }
});

function msOfIso(value) {
  return Date.parse(value);
}

test("bring_in: a join slower than 10 s goes back to the sender and tells the colleague", () => {
  const bi = startBringIn(baseCall(T0), STAFF, {
    actorId: "a", agentId: "b", now: T0, presence: available(T0),
  });
  const tid = bi.call.transfer.id;
  const answered = onOfferAnswer(bi.call, {
    agentId: "b", transferId: tid, socketConnected: true, now: T0 + 100,
  });
  assert.equal(answered.call.joining.agentId, "b");
  assert.equal(answered.call.joining.expires_at, iso(T0 + 100 + JOIN_MS));
  const notYet = tick(answered.call, T0 + 100 + JOIN_MS - 1);
  assert.equal(notYet.call.joining.agentId, "b");
  const slow = tick(answered.call, T0 + 100 + JOIN_MS);
  assert.equal(slow.call.joining, null);
  assert.equal(slow.call.state, "bridged");
  assert.deepEqual(bodyOf(slow).talk, ["a"]);
  assert.ok(slow.commands.some((c) => c.t === "closeBrowser" && c.agentId === "b"));
  assert.ok(slow.notices.some((n) => n.to === "b" && n.text === "The call went back to Ava."));
  assert.ok(slow.events.some((e) => e.type === "transfer.join_failed" && e.reason === "timeout"));
});

test("returnToLine keeps the caller's extra transfer.ended event", () => {
  const off = startOff(T0, { kind: "send_straight" });
  const tid = off.call.transfer.id;
  const lost = onParticipantLost(off.call, { agentId: "a", now: T0 + 1000 });
  const dec = onOfferDecline(lost.call, { agentId: "b", transferId: tid, now: T0 + 2000 });
  assert.equal(dec.ok, true);
  assert.equal(dec.call.state, "queued");
  assert.ok(dec.events.some((e) => e.type === "transfer.ended" && e.transferId === tid && e.reason === "declined"));
  assert.ok(dec.events.some((e) => e.type === "call.queued" && e.returned === true));
  const exp = tick(lost.call, T0 + OFFER_MS);
  assert.equal(exp.call.state, "queued");
  assert.ok(exp.events.some((e) => e.type === "transfer.ended" && e.transferId === tid && e.reason === "expired"));
});
