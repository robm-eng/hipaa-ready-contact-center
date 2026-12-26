import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import {
  desk,
  valid,
  active,
  label,
  tone,
  callWords,
  phoneFailedFor,
  waitingPreview,
  savedAgentId,
  AGENT_STORAGE_KEY,
  shouldJoinPhoneCall,
} from "../components/workspace/model.mjs";
import { createCallEngine } from "../lib/call-engine.mjs";
const read = (e) => desk({ mode: "demo", snapshot: e.snapshot() }, "agt_maya");
test("reassigned offers are not answerable by the old agent", () => {
  const e = createCallEngine(),
    c = e.enqueueInbound({ queue_id: "q_intake" }).call;
  assert.equal(read(e).offer.id, c.id);
  e.rejectQueued("agt_maya", c.id);
  assert.equal(read(e).offer, undefined);
});
test("a signed-in live viewer with no staff link gets no desk fallback", () => {
  const e = createCallEngine();
  const c = e.enqueueInbound({ queue_id: "q_intake" }).call;
  e.answerQueued("agt_maya", c.id);
  e.onAgentAnswered(c.id, "fixture");
  e.onBridged(c.id);
  const snapshot = e.snapshot();
  const admin = desk({ mode: "live", snapshot }, "", undefined, { noFallback: true });
  assert.equal(admin.agent, null);
  assert.equal(admin.call, undefined);
  assert.equal(admin.stage, undefined);
  assert.equal(admin.offer, undefined);
  assert.equal(admin.wrap, undefined);
  assert.equal(admin.reason, "No agent assigned");
  const demo = desk({ mode: "demo", snapshot }, "");
  assert.equal(demo.agent.id, "agt_maya");
});
test("the live signed-in workspace uses the strict desk view and viewer id", async () => {
  const workspace = await readFile("components/workspace/Workspace.jsx", "utf8");
  assert.match(workspace, /const strictDesk = Boolean\(access && liveMode\)/);
  assert.match(workspace, /noFallback: strictDesk/);
  assert.match(workspace, /const viewerId = strictDesk/);
});
test("History reloads finished calls when switching tabs from Supervisor", async () => {
  const workspace = await readFile("components/workspace/Workspace.jsx", "utf8");
  assert.match(workspace, /\}, \[page, finishedPulse\]\);/);
});
test("transferred work stays in wrap even when another caller is waiting", () => {
  const e = createCallEngine(),
    c = e.enqueueInbound({ queue_id: "q_intake" }).call;
  e.answerQueued("agt_maya", c.id);
  e.onAgentAnswered(c.id, "fixture");
  e.onBridged(c.id);
  e.enqueueInbound({ queue_id: "q_intake" });
  const snapshot = e.snapshot();
  const row = snapshot.calls.find((item) => item.id === c.id);
  row.state = "transferred";
  row.agent_id = "agt_maya";
  row.disposition = null;
  const view = desk({ mode: "demo", snapshot }, "agt_maya");
  assert.equal(view.waiting.length, 1);
  assert.equal(view.call, undefined);
  assert.equal(view.stage.id, c.id);
  assert.equal(view.s.calls.filter(active).length, 0);
});
test("the remembered live agent choice is restored only for a known staff member", () => {
  const staff = [{ id: "agt_maya" }, { id: "agt_priya" }];
  const store = (value) => ({ getItem: (key) => (key === AGENT_STORAGE_KEY ? value : null) });
  assert.equal(savedAgentId(store("agt_priya"), staff), "agt_priya");
  assert.equal(savedAgentId(store("agt_unknown"), staff), "");
  assert.equal(savedAgentId(store(null), staff), "");
  assert.equal(savedAgentId(null, staff), "");
  assert.equal(
    savedAgentId(
      {
        getItem() {
          throw new Error("blocked");
        },
      },
      staff,
    ),
    "",
  );
});
test("a declined call stays in Waiting for manual pickup when no other agent is available", () => {
  const e = createCallEngine();
  for (const id of ["agt_luis", "agt_priya", "agt_owen"]) {
    e.setAgentStatus(id, "Away");
  }
  const c = e.enqueueInbound({ queue_id: "q_intake" }).call;
  assert.equal(read(e).offer.id, c.id);
  e.rejectQueued("agt_maya", c.id);
  const view = read(e);
  assert.equal(view.offer, undefined);
  assert.equal(view.stage, undefined);
  assert.equal(view.waiting.length, 1);
  assert.equal(view.waiting[0].id, c.id);
  const picked = e.answerQueued("agt_maya", c.id);
  assert.equal(picked.call.agent_id, "agt_maya");
  assert.equal(picked.call.state, "agent_ringing");
});
test("a queued call nobody was offered is not shown as a browser offer", () => {
  const snapshot = {
    agents: [
      {
        id: "agt_owen",
        kind: "agent",
        display_name: "Owen Blake",
        status: "Available",
        endpoint_value: "",
        skills: [{ skill: "intake" }],
      },
    ],
    legs: [],
    contacts: [],
    queues: [],
    calls: [
      {
        id: "call-queued",
        state: "queued",
        queue_id: "q_intake",
        skill: "intake",
        direction: "inbound",
        created_at: "2026-12-25T12:00:00.000Z",
        offered_agent_id: null,
      },
    ],
    settings: {},
  };
  const browser = desk({ mode: "demo", softphone: { enabled: true }, snapshot }, "agt_owen");
  assert.equal(browser.offer, undefined);
  assert.equal(browser.stage, undefined);
  assert.equal(browser.waiting.length, 1);
  const legacy = desk({ mode: "demo", snapshot }, "agt_owen");
  assert.equal(legacy.offer?.id, "call-queued");
});

test("a queued call that avoids an agent is not offered to them", () => {
  const e = createCallEngine();
  for (const id of ["agt_luis", "agt_priya", "agt_owen"]) {
    e.setAgentStatus(id, "Away");
  }
  const c = e.enqueueInbound({ queue_id: "q_intake" }).call;
  const snapshot = e.snapshot();
  snapshot.calls.find((item) => item.id === c.id).avoid_agent_ids = ["agt_maya"];
  const view = desk({ mode: "demo", snapshot }, "agt_maya");
  assert.equal(view.offer, undefined);
  assert.equal(view.stage, undefined);
  assert.equal(view.waiting[0].id, c.id);
});
test("the phone does not rejoin a call it just heard end", () => {
  const base = { status: "ready", callId: null, target: "call_1" };
  assert.equal(
    shouldJoinPhoneCall({ ...base, previousTarget: "", lastClose: null }),
    true,
    "first join",
  );
  assert.equal(
    shouldJoinPhoneCall({
      ...base,
      previousTarget: "call_1",
      lastClose: { state: "ended", reason: "ended" },
    }),
    false,
    "call just ended, workspace state has not caught up yet",
  );
  assert.equal(
    shouldJoinPhoneCall({ ...base, previousTarget: "call_1", lastClose: null }),
    true,
    "Use it here clears lastClose and rejoins the same call",
  );
  assert.equal(
    shouldJoinPhoneCall({
      ...base,
      target: "call_2",
      previousTarget: "call_1",
      lastClose: { state: "ended" },
    }),
    true,
    "a different call joins",
  );
  assert.equal(
    shouldJoinPhoneCall({ ...base, callId: "call_1", previousTarget: "" }),
    false,
    "already on the call",
  );
});
test("a phone that failed a call is not offered that caller in the UI", () => {
  const e = createCallEngine();
  for (const id of ["agt_luis", "agt_priya", "agt_owen"]) {
    e.setAgentStatus(id, "Away");
  }
  e.setAgentEndpoint("agt_maya", "pstn", "+12028675303");
  const queued = e.enqueueInbound({ queue_id: "q_intake" }).call;
  e.answerQueued("agt_maya", queued.id);
  e.attachControlId(queued.id, "agent", "dead-agent-leg");
  e.markLegControl("dead-agent-leg", { state: "ended" });
  e.rejectQueued("agt_maya", queued.id);
  const view = read(e);
  const call = view.s.calls.find((c) => c.id === queued.id);
  assert.equal(call.offered_agent_id, null);
  assert.equal(phoneFailedFor(view.s, call, view.agent), true);
  assert.equal(view.offer, undefined);
});
test("an unanswered outbound failure does not open wrap-up in the UI", () => {
  const e = createCallEngine();
  const started = e.startOutbound({
    agentId: "agt_maya",
    destination: "+14155550181",
  });
  e.failCall(started.call.id, "call_rejected");
  const view = read(e);
  assert.equal(view.wrap, undefined);
  assert.equal(view.reason, "");
  assert.equal(view.s.calls.find((c) => c.id === started.call.id).failure_reason, "call_rejected");
});
test("outbound does not show a connection before the bridge", () => {
  const e = createCallEngine(),
    c = e.startOutbound({
      agentId: "agt_maya",
      destination: "+14155550181",
    }).call;
  e.onAgentAnswered(c.id, "agent");
  assert.equal(label(read(e).stage), "Dialing caller");
  e.onBridged(c.id);
  assert.equal(label(read(e).stage), "Connected");
});
test("hold and resume labels wait for confirmation", () => {
  const e = createCallEngine();
  const c = e.startOutbound({
    agentId: "agt_maya",
    destination: "+14155550181",
  }).call;
  e.onAgentAnswered(c.id, "agent");
  e.onBridged(c.id);
  assert.equal(label(read(e).stage), "Connected");
  e.hold(c.id);
  assert.equal(read(e).stage.state, "bridged");
  assert.equal(label(read(e).stage), "Placing on hold...");
  e.confirmControl(c.id, "hold", true);
  assert.equal(label(read(e).stage), "On hold");
  e.unhold(c.id);
  assert.equal(label(read(e).stage), "Resuming...");
  e.confirmControl(c.id, "unhold", true);
  assert.equal(label(read(e).stage), "Connected");
});
test("Recent calls and History share plain words for callback askers, waiting leavers and closed or full lines", () => {
  const ended = {
    state: "ended",
    direction: "inbound",
    connected_at: null,
    disposition: null,
    failure_reason: "clips_done",
    callback_id: null,
    queue_id: null,
    line_id: "q_intake",
  };
  const asked = {
    ...ended,
    disposition: "Callback requested",
    failure_reason: "clips_done",
    callback_id: "cb_1",
  };
  assert.deepEqual(callWords(asked), { text: "Asked for a call back", tone: "" });
  assert.equal(label(asked), "Asked for a call back");
  assert.equal(tone(asked), "");

  const left = {
    ...ended,
    queue_id: "q_intake",
    line_id: "q_intake",
    failure_reason: "normal_clearing",
  };
  assert.deepEqual(callWords(left), { text: "Left while waiting", tone: "" });

  assert.deepEqual(callWords({ ...ended, line_result: "line_closed" }), {
    text: "Line closed",
    tone: "",
  });
  assert.deepEqual(callWords({ ...ended, line_result: "line_full" }), {
    text: "Line full",
    tone: "",
  });

  const failed = {
    ...ended,
    direction: "outbound",
    failure_reason: "call_rejected",
  };
  assert.deepEqual(callWords(failed), { text: "Failed", tone: "alert" });
});

test("the sidebar waiting list shows the first five and counts the rest", () => {
  const waiting = Array.from({ length: 40 }, (_, i) => ({ id: `call_${i}` }));
  const preview = waitingPreview(waiting);
  assert.equal(preview.rows.length, 5);
  assert.deepEqual(preview.rows.map((c) => c.id), [
    "call_0",
    "call_1",
    "call_2",
    "call_3",
    "call_4",
  ]);
  assert.equal(preview.more, 35);
  assert.deepEqual(waitingPreview(waiting.slice(0, 3)), {
    rows: waiting.slice(0, 3),
    more: 0,
  });
});

test("normalize and validate external destinations and block live fixtures", () => {
  for (const x of [
    "bad number",
    "12",
    "sip:invalid",
    "+14155550181",
    "sip:desk@example.invalid",
    "+141555501810abc",
  ])
    assert.equal(valid(x, true), "");
  assert.equal(valid("(415) 555-0181", false), "+14155550181");
  assert.equal(valid("sip:desk@example.invalid", false, true), "");
});
