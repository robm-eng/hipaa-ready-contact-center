import test from "node:test";
import assert from "node:assert/strict";
import { MemoryStore } from "../lib/center/store.mjs";
import { openCenter } from "../lib/center/center.mjs";
import { callPlans, seedCallRecords } from "../lib/center/calls.mjs";
import { staffForChangedRecords } from "../lib/center/change-staff.mjs";
import { desk } from "../components/workspace/model.mjs";

const T0 = Date.parse("2026-12-26T12:00:00.000Z");
const iso = (ms) => new Date(ms).toISOString();

async function withBusyMode(value, fn) {
  const previous = {
    CC_BUSY_LINES: process.env.CC_BUSY_LINES,
    CC_TRANSFERS: process.env.CC_TRANSFERS,
  };
  process.env.CC_BUSY_LINES = value;
  process.env.CC_TRANSFERS = "1";
  try {
    return await fn();
  } finally {
    if (previous.CC_BUSY_LINES === undefined) delete process.env.CC_BUSY_LINES;
    else process.env.CC_BUSY_LINES = previous.CC_BUSY_LINES;
    if (previous.CC_TRANSFERS === undefined) delete process.env.CC_TRANSFERS;
    else process.env.CC_TRANSFERS = previous.CC_TRANSFERS;
  }
}

function makeRecords(now = T0) {
  const records = seedCallRecords({
    settings: { softphone: true, autoRing: false, mode: "live" },
  });
  // Admin agent holds all queue skills (intake, referral, triage), matching
  // a live contact-center admin who can answer every line.
  records["agent:agt_maya"] = {
    ...records["agent:agt_maya"],
    display_name: "Admin Agent",
    status: "Busy",
    skills: [
      { skill: "intake", proficiency: 9 },
      { skill: "referral", proficiency: 9 },
      { skill: "triage", proficiency: 9 },
    ],
  };
  // Second browser agent assigned specifically to the triage line.
  records["agent:agt_priya"] = {
    ...records["agent:agt_priya"],
    display_name: "Triage Agent",
    status: "Available",
    skills: [{ skill: "triage", proficiency: 10 }],
  };
  // Third browser agent assigned only to referral line.
  records["agent:agt_luis"] = {
    ...records["agent:agt_luis"],
    display_name: "Referral Agent",
    status: "Available",
    skills: [{ skill: "referral", proficiency: 9 }],
  };
  records["agent:agt_owen"] = {
    ...records["agent:agt_owen"],
    status: "Away",
  };
  for (const id of ["agt_maya", "agt_priya", "agt_luis"]) {
    records[`presence:${id}`] = {
      tab: `tab_${id}`,
      ready: true,
      mic: "granted",
      last_seen_ms: now,
      updated_at: iso(now),
    };
  }
  records["call:call_live"] = {
    id: "call_live",
    state: "bridged",
    direction: "inbound",
    staff_audio: "browser",
    agent_id: "agt_maya",
    offered_agent_id: "agt_maya",
    queue_id: "q_intake",
    line_id: "q_intake",
    skill: "intake",
    caller_label: "Alex Rivera",
    caller_number: "+14155550199",
    connected_at: iso(now - 15000),
    created_at: iso(now - 25000),
    queue_entered_at: iso(now - 25000),
    updated_at: iso(now - 1000),
    stream_state: "started",
    stream_seq: 1,
    stream_ring: false,
    stream_line: false,
    caller_speech: { state: "none", seq: 1 },
    disposition: null,
    transfer: null,
    joining: null,
    parts: [],
    avoid_agent_ids: [],
    declined_agent_ids: [],
  };
  records["leg:leg_cust_live"] = {
    id: "leg_cust_live",
    work_item_id: "call_live",
    leg_role: "customer",
    endpoint_type: "pstn",
    endpoint_value: "+14155550199",
    call_control_id: "cc_cust_live",
    state: "bridged",
    created_at: iso(now - 25000),
    updated_at: iso(now - 15000),
  };
  records["leg:leg_agt_live"] = {
    id: "leg_agt_live",
    work_item_id: "call_live",
    leg_role: "agent",
    endpoint_type: "browser",
    endpoint_value: null,
    call_control_id: null,
    state: "bridged",
    created_at: iso(now - 15000),
    updated_at: iso(now - 15000),
  };
  return records;
}

function commandRows(records, sinceSeq = 0) {
  return Object.values(records)
    .filter((row) => row && typeof row === "object" && row.kind && Number(row.seq) > sinceSeq)
    .sort((a, b) => Number(a.seq) - Number(b.seq));
}

function maxSeq(records) {
  return Math.max(
    0,
    ...Object.values(records)
      .filter((row) => row && typeof row === "object" && row.seq != null)
      .map((row) => Number(row.seq) || 0),
  );
}

for (const busyMode of ["1", "0"]) {
  test(`blind queue transfer (BUSY_LINES=${busyMode}): immediately rings target-queue agent, reuses stream, and completes both wrap-ups`, async () => {
    await withBusyMode(busyMode, async () => {
      let now = T0;
      const store = new MemoryStore({ records: makeRecords(now) });
      const center = await openCenter({
        store,
        plans: callPlans(),
        clock: () => now,
      });

      const beforeRecords = center.read();
      const seqBefore = maxSeq(beforeRecords);

      // Admin blind-transfers the live call straight to Tier 2 Triage (q_triage).
      const transferred = await center.submit({
        id: `blind-line-${busyMode}`,
        type: "transfer.start",
        callId: "call_live",
        agentId: "agt_maya",
        kind: "send_straight",
        target: { kind: "line", id: "q_triage", label: "Tier 2 Triage" },
      });
      assert.equal(transferred.result.ok, true);

      const afterTransfer = center.read();
      const call = afterTransfer["call:call_live"];
      assert.equal(call.state, "agent_ringing", "target-queue agent must ring immediately in the same turn");
      assert.equal(call.queue_id, "q_triage");
      assert.equal(call.skill, "triage");
      assert.equal(call.agent_id, "agt_priya", "must route to target-queue agent, not back to admin or referral");
      assert.equal(call.offered_agent_id, "agt_priya");
      assert.ok((call.avoid_agent_ids ?? []).includes("agt_maya"), "transferring agent must be excluded");
      assert.equal(afterTransfer["agent:agt_priya"].status, "Busy");
      assert.equal(afterTransfer["agent:agt_maya"].status, "Busy");
      assert.equal(afterTransfer["agent:agt_luis"].status, "Available", "other queue agent stays untouched");

      // Change-staff notification includes the target-queue agent so their browser tab refreshes immediately.
      const changedEntries = Object.keys(afterTransfer)
        .filter((k) => afterTransfer[k] !== beforeRecords[k])
        .map((key) => ({ key, before: beforeRecords[key], after: afterTransfer[key] }));
      const notified = staffForChangedRecords(changedEntries);
      assert.ok(notified.staff.includes("agt_priya"), "target-queue agent tab must be notified");
      assert.ok(notified.staff.includes("agt_maya"), "sender tab must be notified");

      // Browser desk model populates the ringing offer on the target-queue agent's screen.
      const targetDesk = desk(
        {
          mode: "live",
          liveReady: true,
          softphone: { enabled: true },
          snapshot: {
            agents: [
              afterTransfer["agent:agt_maya"],
              afterTransfer["agent:agt_priya"],
              afterTransfer["agent:agt_luis"],
            ],
            calls: [call],
            legs: [],
          },
        },
        "agt_priya",
        { ready: true, mic: "granted", state: "ready" },
      );
      assert.equal(targetDesk.offer?.id, "call_live", "target agent's desk must display the ringing offer");

      // Relay control keeps live stream open with waiting music and disconnects sender; no clobbering relay_warm.
      const transferCmds = commandRows(afterTransfer, seqBefore);
      const controls = transferCmds.filter((r) => r.kind === "relay_control" && r.callId === "call_live");
      const warms = transferCmds.filter((r) => r.kind === "relay_warm" && r.callId === "call_live");
      assert.equal(controls.length, 1);
      assert.equal(warms.length, 0, "must not emit relay_warm after relay_control for the same call");
      assert.equal(controls[0].body.hold, true);
      assert.equal(controls[0].body.waiting, true);
      assert.deepEqual(controls[0].body.talk, []);
      assert.deepEqual(controls[0].body.bye, [{ user: "agt_maya", reason: "left" }]);
      assert.equal(
        transferCmds.filter((r) => r.command === "stream_start" || r.command === "stream_stop").length,
        0,
        "live stream stays open across blind queue transfer",
      );

      // Target-queue agent clicks Answer: bridges immediately on existing live stream and opens owner part.
      now += 2000;
      const seqBeforeAnswer = maxSeq(afterTransfer);
      const answered = await center.submit({
        id: `answer-target-${busyMode}`,
        type: "call.answerQueued",
        callId: "call_live",
        agentId: "agt_priya",
      });
      assert.equal(answered.result.call.id, "call_live");
      const afterAnswer = center.read();
      const bridged = afterAnswer["call:call_live"];
      assert.equal(bridged.state, "bridged");
      assert.equal(bridged.agent_id, "agt_priya");
      assert.equal(bridged.stream_state, "started");
      assert.equal(bridged.parts.length, 2, "answering a line-transferred call opens an owner part for receiver");
      assert.equal(bridged.parts[0].agent_id, "agt_maya");
      assert.equal(bridged.parts[0].end_reason, "line");
      assert.equal(bridged.parts[1].agent_id, "agt_priya");
      assert.equal(bridged.parts[1].role, "owner");
      assert.equal(bridged.parts[1].ended_at, null);

      const answerCmds = commandRows(afterAnswer, seqBeforeAnswer);
      assert.equal(
        answerCmds.filter((r) => r.command === "stream_start").length,
        0,
        "must reuse the already-started live stream without sending a duplicate stream_start",
      );
      const bridgeControl = answerCmds.find((r) => r.kind === "relay_control" && r.callId === "call_live");
      assert.ok(bridgeControl);
      assert.deepEqual(bridgeControl.body.talk, ["agt_priya"]);
      assert.equal(bridgeControl.body.hold, false);
      assert.equal(bridgeControl.body.waiting, false);

      // Sender finishes their own wrap-up independently without disturbing target agent's live call.
      now += 1000;
      const mayaSaved = await center.submit({
        id: `maya-wrap-${busyMode}`,
        type: "transfer.saveOutcome",
        callId: "call_live",
        agentId: "agt_maya",
        partId: bridged.parts[0].id,
        outcome: "Passed to Tier 2 Triage",
      });
      assert.equal(mayaSaved.result.ok, true);
      assert.equal(center.read()["agent:agt_maya"].status, "Available");
      assert.equal(center.read()["call:call_live"].state, "bridged");
      assert.equal(center.read()["call:call_live"].agent_id, "agt_priya");

      // Target agent hangs up -> enters wrap-up cleanly -> saves outcome -> call archives to history.
      now += 5000;
      const hungUp = await center.submit({
        id: `priya-hangup-${busyMode}`,
        type: "call.hangup",
        callId: "call_live",
        agentId: "agt_priya",
      });
      assert.equal(hungUp.result.ok, true);
      const ended = center.read()["call:call_live"];
      assert.equal(ended.state, "ended");
      assert.equal(ended.parts[1].ended_at != null, true);
      assert.equal(ended.parts[1].outcome, null);
      assert.equal(center.read()["agent:agt_priya"].status, "Busy");

      now += 1000;
      const priyaSaved = await center.submit({
        id: `priya-wrap-${busyMode}`,
        type: "call.dispose",
        callId: "call_live",
        agentId: "agt_priya",
        disposition: "Resolved",
        notes: "Completed triage intake.",
      });
      assert.equal(priyaSaved.result.ok, true);
      const finalRecords = center.read();
      assert.equal(finalRecords["agent:agt_priya"].status, "Available");
      assert.equal(finalRecords["call:call_live"], undefined, "archived to history once both parts have outcomes");
      const history = finalRecords["history:call_live"];
      assert.ok(history);
      assert.equal(history.call.parts.length, 2);
      assert.equal(history.call.parts[0].outcome, "Passed to Tier 2 Triage");
      assert.equal(history.call.parts[1].outcome, "Resolved");
    });
  });

  test(`blind queue transfer busy-queue fallback & sender exclusion (BUSY_LINES=${busyMode})`, async () => {
    await withBusyMode(busyMode, async () => {
      let now = T0;
      const records = makeRecords(now);
      // Target-queue agent is currently Busy on another call.
      records["agent:agt_priya"].status = "Busy";
      const store = new MemoryStore({ records });
      const center = await openCenter({
        store,
        plans: callPlans(),
        clock: () => now,
      });

      const started = await center.submit({
        id: `busy-line-${busyMode}`,
        type: "transfer.start",
        callId: "call_live",
        agentId: "agt_maya",
        kind: "send_straight",
        target: { kind: "line", id: "q_triage", label: "Tier 2 Triage" },
      });
      assert.equal(started.result.ok, true);
      let call = center.read()["call:call_live"];
      assert.equal(call.state, "queued", "must stay queued when no target-queue agent is free");
      assert.equal(call.queue_id, "q_triage");
      assert.equal(call.agent_id, null);
      assert.equal(call.offered_agent_id, null);
      assert.ok((call.avoid_agent_ids ?? []).includes("agt_maya"));

      // Sender (who ALSO has the triage skill!) finishes wrap-up and becomes Available:
      // the call must NEVER route back to the sender.
      now += 1000;
      const mayaSaved = await center.submit({
        id: `busy-maya-wrap-${busyMode}`,
        type: "transfer.saveOutcome",
        callId: "call_live",
        agentId: "agt_maya",
        partId: call.parts[0].id,
        outcome: "Passed to Tier 2 Triage",
      });
      assert.equal(mayaSaved.result.ok, true);
      assert.equal(center.read()["agent:agt_maya"].status, "Available");
      call = center.read()["call:call_live"];
      assert.equal(call.state, "queued", "call must not bounce back to sender even when sender has target skill");
      assert.equal(call.agent_id, null);
      assert.equal(call.offered_agent_id, null);

      // As soon as the target-queue agent becomes Available, the call rings them immediately.
      now += 1000;
      const freed = await center.submit({
        id: `busy-priya-free-${busyMode}`,
        type: "call.setAgentStatus",
        agentId: "agt_priya",
        status: "Available",
      });
      assert.equal(freed.result.agent.id, "agt_priya");
      call = center.read()["call:call_live"];
      assert.equal(call.state, "agent_ringing");
      assert.equal(call.agent_id, "agt_priya");
      assert.equal(call.offered_agent_id, "agt_priya");
      assert.equal(call.queue_id, "q_triage");
    });
  });
}

test("warm transfer (talk_first) to a specific colleague regression check", async () => {
  await withBusyMode("1", async () => {
    let now = T0;
    const store = new MemoryStore({ records: makeRecords(now) });
    const center = await openCenter({
      store,
      plans: callPlans(),
      clock: () => now,
    });

    const started = await center.submit({
      id: "warm-start",
      type: "transfer.start",
      callId: "call_live",
      agentId: "agt_maya",
      kind: "talk_first",
      target: { kind: "agent", id: "agt_priya", label: "Triage Agent" },
    });
    assert.equal(started.result.ok, true);
    let call = center.read()["call:call_live"];
    assert.equal(call.state, "transferring");
    assert.equal(call.transfer.kind, "talk_first");
    assert.equal(call.transfer.to, "agt_priya");

    now += 1000;
    const answered = await center.submit({
      id: "warm-answer",
      type: "transfer.answer",
      callId: "call_live",
      agentId: "agt_priya",
      transferId: call.transfer.id,
      socketConnected: true,
    });
    assert.equal(answered.result.ok, true);
    call = center.read()["call:call_live"];
    assert.equal(call.transfer.state, "consulting");

    now += 1000;
    const sent = await center.submit({
      id: "warm-send",
      type: "transfer.sendNow",
      callId: "call_live",
      agentId: "agt_maya",
      transferId: call.transfer.id,
    });
    assert.equal(sent.result.ok, true);
    call = center.read()["call:call_live"];
    assert.equal(call.agent_id, "agt_priya");
    assert.equal(call.state, "bridged");
  });
});

test("live-mode queue overflow respects avoid_agent_ids and never bounces back to transferring agent", async () => {
  await withBusyMode("0", async () => {
    let now = T0;
    const records = makeRecords(now);
    records["queue:q_triage"] = {
      ...records["queue:q_triage"],
      max_wait_seconds: 10,
      overflow_queue_id: "q_referral",
    };
    records["agent:agt_priya"].status = "Busy";
    records["agent:agt_luis"].status = "Busy";
    const store = new MemoryStore({ records });
    const center = await openCenter({
      store,
      plans: callPlans(),
      clock: () => now,
    });

    // Blind transfer to busy q_triage.
    await center.submit({
      id: "ov-start",
      type: "transfer.start",
      callId: "call_live",
      agentId: "agt_maya",
      kind: "send_straight",
      target: { kind: "line", id: "q_triage", label: "Tier 2 Triage" },
    });
    const partId = center.read()["call:call_live"].parts[0].id;
    // Sender becomes Available (and has referral skill!).
    await center.submit({
      id: "ov-wrap",
      type: "transfer.saveOutcome",
      callId: "call_live",
      agentId: "agt_maya",
      partId,
      outcome: "Passed to Tier 2 Triage",
    });
    assert.equal(center.read()["agent:agt_maya"].status, "Available");

    // Advance clock past max_wait_seconds so q_triage overflows to q_referral.
    now += 30000;
    const ticked = await center.submit({
      id: "ov-tick",
      type: "call.tick",
      now,
    });
    assert.equal(ticked.result.ok, true);
    const afterTick = center.read()["call:call_live"];
    assert.equal(afterTick.queue_id, "q_referral");
    assert.equal(afterTick.state, "queued", "overflow must not route back to excluded transferring agent");
    assert.equal(afterTick.agent_id, null);
  });
});
