import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { MemoryStore } from "../lib/center/store.mjs";
import { openCenter } from "../lib/center/center.mjs";
import { callPlans, seedCallRecords } from "../lib/center/calls.mjs";
import { draftsPlans } from "../lib/center/drafts.mjs";
import { ACCESS_RULES, guardedPlans, peoplePlans } from "../lib/center/people.mjs";
import { supervisionPlans } from "../lib/center/supervision.mjs";
import { TRANSFER_EVENT_TYPES } from "../lib/center/transfers.mjs";
import { transfersEnabled, busyLinesEnabled } from "../lib/access.mjs";
import { TRANSFERS_OFF_MESSAGE } from "../lib/refusal-messages.mjs";
import { errorText } from "../components/transfers/events.mjs";
import {
  afterHours,
  claimCallback,
  enqueueTransferred,
  onCallerKey,
  onRouteToLine,
  tick,
} from "../lib/lines.mjs";
import { callDeadlines } from "../lib/center/tick.mjs";

if (!process.env.CC_LOCAL_DB_PATH) process.env.CC_LOCAL_DB_PATH = ":memory:";

const T0 = Date.parse("2026-12-24T12:00:00.000Z");
const iso = (ms) => new Date(ms).toISOString();
const CALL_ID = "call_jordan";
const MAYA = "agt_maya";
const LUIS = "agt_luis";

function withEnv(values, fn) {
  const previous = {};
  for (const key of Object.keys(values)) {
    previous[key] = process.env[key];
    if (values[key] === undefined) delete process.env[key];
    else process.env[key] = values[key];
  }
  const restore = () => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  };
  try {
    const result = fn();
    if (result && typeof result.then === "function") return result.finally(restore);
    restore();
    return result;
  } catch (error) {
    restore();
    throw error;
  }
}

function baseRecords(now = T0) {
  const records = seedCallRecords({
    settings: { softphone: true, autoRing: false, mode: "demo" },
  });
  records[`call:${CALL_ID}`] = {
    id: CALL_ID,
    state: "bridged",
    direction: "inbound",
    agent_id: MAYA,
    queue_id: "q_intake",
    caller_label: "Jordan Alvarez",
    caller_number: "+14155550181",
    connected_at: iso(now - 5000),
    created_at: iso(now - 5000),
    queue_entered_at: iso(now - 5000),
    disposition: null,
    transfer: null,
    joining: null,
    parts: [],
  };
  for (const id of [MAYA, LUIS]) {
    records[`agent:${id}`] = {
      ...records[`agent:${id}`],
      id,
      status: "Available",
    };
    records[`presence:${id}`] = {
      tab: "t1",
      ready: true,
      mic: "granted",
      last_seen_ms: now,
      updated_at: iso(now),
    };
  }
  records["callback:cb_waiting"] = {
    id: "cb_waiting",
    phone: "+14155550182",
    name: "Riley Nguyen",
    reason: "Made-up waiting callback",
    status: "pending",
    queue_id: "q_intake",
    skill: "intake",
    created_at: iso(now - 60_000),
    updated_at: iso(now - 60_000),
  };
  records[`draft:${CALL_ID}:${MAYA}`] = {
    call_id: CALL_ID,
    agent_id: MAYA,
    notes: "Made-up note before switch change",
    outcome: null,
    updated_at: iso(now - 1000),
  };
  records["person:person_maya"] = {
    id: "person_maya",
    username: "maya.fixture",
    display_name: "Maya Chen",
    role: "agent",
    staff_id: MAYA,
    active: true,
    password_hash: "made-up-hash",
    password_salt: "made-up-salt",
    must_change_password: false,
    auth_source: "password",
    version: 1,
    created_at: iso(now - 10_000),
    updated_at: iso(now - 10_000),
  };
  records["session:sess_maya"] = {
    id: "sess_maya",
    user_id: "person_maya",
    created_at: iso(now - 1000),
    expires_at: iso(now + 12 * 60 * 60 * 1000),
    idle_at: iso(now - 1000),
    revoked_at: null,
  };
  records["person:person_supervisor"] = {
    ...records["person:person_maya"],
    id: "person_supervisor",
    username: "maya.supervisor",
    display_name: "Maya Supervisor",
    role: "supervisor",
  };
  records["session:sess_supervisor"] = {
    ...records["session:sess_maya"],
    id: "sess_supervisor",
    user_id: "person_supervisor",
  };
  return records;
}

function allPlans() {
  return guardedPlans(
    { ...callPlans(), ...draftsPlans(), ...peoplePlans(), ...supervisionPlans() },
    { ...ACCESS_RULES },
    { legacyWhenOff: true },
  );
}

async function openSwitchCenter() {
  const store = new MemoryStore({ records: baseRecords() });
  const center = await openCenter({ store, plans: allPlans(), clock: () => T0 });
  return { center, store };
}

test("login switch: off allows legacy sessionless work with open transfer/callbacks/draft; on denies sessionless requests but keeps work and existing sessions; flipping back keeps everything", async () => {
  await withEnv({ CC_PERSON_LOGIN: undefined, CC_TRANSFERS: "1", CC_BUSY_LINES: "1" }, async () => {
    const { center } = await openSwitchCenter();
    const before = center.read();
    assert.equal(before["callback:cb_waiting"].status, "pending");
    assert.ok(before[`draft:${CALL_ID}:${MAYA}`]);

    const started = await center.submit({
      id: "switch-start-1",
      type: "transfer.start",
      by: { personId: "legacy_user" },
      callId: CALL_ID,
      agentId: MAYA,
      kind: "send_straight",
      target: { kind: "agent", id: LUIS, label: "Luis Ortega" },
    });
    assert.equal(started.result.ok, true, JSON.stringify(started.result));
    const afterStart = center.read();
    assert.equal(afterStart[`call:${CALL_ID}`].state, "transferring");
    assert.equal(afterStart[`call:${CALL_ID}`].transfer.state, "offering");
    assert.equal(afterStart["callback:cb_waiting"].status, "pending");
    assert.equal(afterStart[`draft:${CALL_ID}:${MAYA}`].notes, "Made-up note before switch change");

    // Turn person logins on while a transfer is in progress and callbacks wait.
    process.env.CC_PERSON_LOGIN = "1";
    const versionBeforeDenied = center.version;
    const denied = await center.submit({
      id: "switch-denied-1",
      type: "transfer.cancel",
      by: { personId: "legacy_user" },
      callId: CALL_ID,
      agentId: MAYA,
    });
    assert.deepEqual(denied.result, { ok: false, denied: true, reason: "signed_out" });
    assert.equal(center.version, versionBeforeDenied);
    const stillThere = center.read();
    assert.equal(stillThere[`call:${CALL_ID}`].transfer.state, "offering");
    assert.equal(stillThere["callback:cb_waiting"].status, "pending");
    assert.equal(stillThere[`draft:${CALL_ID}:${MAYA}`].notes, "Made-up note before switch change");

    // An existing valid person session keeps working with the switch on.
    const sessionDraft = await center.submit({
      id: "switch-session-1",
      type: "draft.save",
      session_id: "sess_maya",
      callId: CALL_ID,
      agentId: MAYA,
      notes: "Session note while switch is on",
      outcome: "Callback scheduled",
    });
    assert.equal(sessionDraft.result.draft.notes, "Session note while switch is on");
    assert.equal(center.read()["callback:cb_waiting"].status, "pending");

    // Turn the login switch off with the transfer and callbacks still open.
    delete process.env.CC_PERSON_LOGIN;
    const cancelled = await center.submit({
      id: "switch-cancel-1",
      type: "transfer.cancel",
      by: { personId: "legacy_user" },
      callId: CALL_ID,
      agentId: MAYA,
    });
    assert.notEqual(cancelled.result.ok, false, JSON.stringify(cancelled.result));
    const afterCancel = center.read();
    assert.equal(afterCancel[`call:${CALL_ID}`].transfer, null);
    assert.equal(afterCancel[`call:${CALL_ID}`].state, "bridged");
    assert.equal(afterCancel["callback:cb_waiting"].status, "pending");
    assert.equal(
      afterCancel[`draft:${CALL_ID}:${MAYA}`].notes,
      "Session note while switch is on",
    );
    assert.ok(afterCancel["person:person_maya"]);
    assert.ok(afterCancel["session:sess_maya"]);

    // A valid session still works after the switch flips off too.
    const sessionAgain = await center.submit({
      id: "switch-session-2",
      type: "draft.save",
      session_id: "sess_maya",
      callId: CALL_ID,
      agentId: MAYA,
      notes: "Session note after switch off",
      outcome: null,
    });
    assert.equal(sessionAgain.result.draft.notes, "Session note after switch off");
  });
});

test("every Phase 3 feature has an off-by-default server switch returning 404 FEATURE_DISABLED", async () => {
  const { FEATURES, featureFlags, featureEnabled, requireFeature, assertFeature } = await import(
    "../lib/features.mjs"
  );
  const expected = [
    ["recording", "CC_FEATURE_RECORDING"],
    ["ai_assistants", "CC_FEATURE_AI_ASSISTANTS"],
    ["unified_messaging", "CC_FEATURE_UNIFIED_MESSAGING"],
    ["chat_email_channels", "CC_FEATURE_CHAT_EMAIL_CHANNELS"],
    ["customer_profile", "CC_FEATURE_CUSTOMER_PROFILE"],
    ["onboarding", "CC_FEATURE_ONBOARDING"],
  ];
  assert.deepEqual(
    FEATURES.map((feature) => [feature.name, feature.env]),
    expected,
  );
  const flags = featureFlags({});
  assert.equal(Object.keys(flags).length, expected.length);
  for (const [name, env] of expected) {
    assert.equal(flags[name], false);
    assert.equal(featureEnabled(name, {}), false);
    const response = requireFeature(name, {});
    assert.equal(response.status, 404);
    const body = await response.json();
    assert.equal(body.code, "FEATURE_DISABLED");
    assert.equal(body.feature, name);
    assert.throws(
      () => assertFeature(name, {}),
      (error) => error.status === 404 && error.code === "FEATURE_DISABLED",
    );
    assert.equal(requireFeature(name, { [env]: "1" }), null);
    assert.throws(() => requireFeature("not_a_feature", {}));
  }
});

test("AI assistant switch: turning the feature off with an open handoff request refuses actions but keeps the saved session; turning it back on completes the handoff", async () => {
  const db = await import("../lib/db.mjs");
  const ai = await import("../lib/ai-assistants.mjs");
  await withEnv({ CC_FEATURE_AI_ASSISTANTS: undefined }, async () => {
    process.env.CC_FEATURE_AI_ASSISTANTS = "1";
    let sessionId;
    try {
      const assistant = await ai.createAssistant({
        name: "Made-up Handoff Assistant",
        status: "active",
        instructions: "Made-up instructions only.",
        dataRetention: false,
      });
      assert.equal(assistant.status, "active");
      const session = await ai.startAiSession({
        assistantId: assistant.id,
        context: { intent: "made-up-billing-question" },
      });
      sessionId = session.id;
      const handed = await ai.requestAiHandoff({
        sessionId,
        queueId: "q_intake",
        summary: "Made-up handoff summary",
        context: { step: 2 },
      });
      assert.equal(handed.session.status, "handoff_requested");

      delete process.env.CC_FEATURE_AI_ASSISTANTS;
      await assert.rejects(
        () => ai.completeAiHandoff(sessionId, { agentId: MAYA }),
        (error) => error.status === 404 && error.code === "FEATURE_DISABLED",
      );
      await assert.rejects(
        () => ai.getAiSession(sessionId),
        (error) => error.status === 404 && error.code === "FEATURE_DISABLED",
      );
      await assert.rejects(
        () => ai.requestAiHandoff({ sessionId, queueId: "q_intake" }),
        (error) => error.status === 404 && error.code === "FEATURE_DISABLED",
      );
      await assert.rejects(
        () => ai.endAiSession(sessionId),
        (error) => error.status === 404 && error.code === "FEATURE_DISABLED",
      );
      const rows = await db.sql("select status, context, handoff_queue_id from ai_sessions where id = $1", [
        sessionId,
      ]);
      assert.equal(rows[0].status, "handoff_requested");
      assert.equal(rows[0].handoff_queue_id, "q_intake");
      const context = JSON.parse(rows[0].context);
      assert.equal(context.intent, "made-up-billing-question");
      assert.equal(context.step, 2);

      process.env.CC_FEATURE_AI_ASSISTANTS = "1";
      const completed = await ai.completeAiHandoff(sessionId, { agentId: MAYA });
      assert.equal(completed.status, "handed_off");
      assert.equal(completed.handoff_agent_id, MAYA);
      assert.equal(completed.context.step, 2);
    } finally {
      if (sessionId) {
        await db.sql("delete from ai_sessions where id = $1", [sessionId]).catch(() => {});
      }
      await db
        .sql("delete from ai_assistants where name = 'Made-up Handoff Assistant'")
        .catch(() => {});
    }
  });
});

test("switch: CC_TRANSFERS off by default refuses new starts plainly with no changes; on allows starts; off mid-flight finishes the transfer", async () => {
  assert.equal(transfersEnabled({}), false);
  assert.equal(transfersEnabled({ CC_TRANSFERS: "0" }), false);
  assert.equal(transfersEnabled({ CC_TRANSFERS: "true" }), false);
  assert.equal(transfersEnabled({ CC_TRANSFERS: "1" }), true);
  assert.equal(transfersEnabled({ CC_TRANSFERS: " 1 " }), true);
  assert.equal(errorText("transfers_off"), TRANSFERS_OFF_MESSAGE);
  assert.match(TRANSFERS_OFF_MESSAGE, /turned off/i);
  assert.doesNotMatch(TRANSFERS_OFF_MESSAGE, /flag|env|feature|runtime/i);

  // Direct legacy submits below carry no person session; this switch test is
  // about the runtime switches, so pin sign-in off to hold in both suites.
  await withEnv(
    { CC_TRANSFERS: undefined, CC_BUSY_LINES: undefined, CC_PERSON_LOGIN: "0" },
    async () => {
    const { center, store } = await openSwitchCenter();
    const before = center.version;
    const startEvent = {
      id: "switch-transfer-off-1",
      type: "transfer.start",
      callId: CALL_ID,
      agentId: MAYA,
      kind: "talk_first",
      target: { kind: "agent", id: LUIS, label: "Luis Ortega" },
    };
    const refused = await center.submit(startEvent);
    assert.deepEqual(refused.result, { ok: false, error: "transfers_off" });
    assert.equal(center.version, before);
    const loaded = await store.load();
    assert.equal(loaded.records[`call:${CALL_ID}`].transfer, null);
    assert.equal(loaded.records["dedupe:switch-transfer-off-1"], undefined);

    const bringIn = await center.submit({
      id: "switch-transfer-off-bringin",
      type: "transfer.bringIn",
      callId: CALL_ID,
      agentId: MAYA,
      targetId: LUIS,
    });
    assert.deepEqual(bringIn.result, { ok: false, error: "transfers_off" });
    assert.equal(center.version, before);

    process.env.CC_TRANSFERS = "0";
    const zeroed = await center.submit({ ...startEvent, id: "switch-transfer-off-zero" });
    assert.deepEqual(zeroed.result, { ok: false, error: "transfers_off" });
    assert.equal(center.version, before);

    process.env.CC_TRANSFERS = "1";
    const started = await center.submit({ ...startEvent, id: "switch-transfer-on-1" });
    assert.equal(started.result.ok, true, JSON.stringify(started.result));
    const startedCall = center.read()[`call:${CALL_ID}`];
    assert.equal(startedCall.transfer.state, "offering");
    const transferId = startedCall.transfer.id;

    // Turn transfers off while the offer is open: answering and handing off finish normally.
    delete process.env.CC_TRANSFERS;
    const answered = await center.submit({
      id: "switch-transfer-answer-1",
      type: "transfer.answer",
      callId: CALL_ID,
      agentId: LUIS,
      transferId,
      socketConnected: true,
    });
    assert.equal(answered.result.ok, true, JSON.stringify(answered.result));
    assert.equal(center.read()[`call:${CALL_ID}`].transfer.state, "consulting");

    const blockedStart = await center.submit({ ...startEvent, id: "switch-transfer-off-mid" });
    assert.deepEqual(blockedStart.result, { ok: false, error: "transfers_off" });

    const sent = await center.submit({
      id: "switch-transfer-send-1",
      type: "transfer.sendNow",
      callId: CALL_ID,
      agentId: MAYA,
      transferId,
    });
    assert.equal(sent.result.ok, true, JSON.stringify(sent.result));
    const live = await center.submit({
      id: "switch-transfer-live-1",
      type: "transfer.userLive",
      callId: CALL_ID,
      agentId: LUIS,
      transferId,
      v: 3,
    });
    assert.equal(live.result.ok, true, JSON.stringify(live.result));
    const finished = center.read()[`call:${CALL_ID}`];
    assert.equal(finished.transfer, null);
    assert.equal(finished.agent_id, LUIS);
    assert.equal(finished.state, "bridged");

    // New starts stay refused while off; turning it back on allows a new start.
    const stillOff = await center.submit({ ...startEvent, id: "switch-transfer-off-after" });
    assert.deepEqual(stillOff.result, { ok: false, error: "transfers_off" });
    process.env.CC_TRANSFERS = "1";
    const fresh = await openSwitchCenter();
    const again = await fresh.center.submit({ ...startEvent, id: "switch-transfer-on-again" });
    assert.equal(again.result.ok, true, JSON.stringify(again.result));
    assert.equal(fresh.center.read()[`call:${CALL_ID}`].transfer.state, "offering");
    },
  );
});

test("switch: supervision uses its own CC_SUPERVISION switch and is not gated by CC_TRANSFERS", async () => {
  await withEnv(
    { CC_TRANSFERS: undefined, CC_BUSY_LINES: undefined, CC_PERSON_LOGIN: "0", CC_SUPERVISION: "1" },
    async () => {
      const { center } = await openSwitchCenter();
      const started = await center.submit({
        id: "switch-supervision-on-1",
        type: "supervision.start",
        callId: CALL_ID,
        supervisorId: "agt_luis",
        actorId: "agt_luis",
      });
      assert.equal(started.result.ok, true, JSON.stringify(started.result));
      const call = center.read()[`call:${CALL_ID}`];
      assert.equal(call.supervision.length, 1);
      assert.equal(call.supervision[0].supervisor_id, "agt_luis");
      assert.equal(call.supervision[0].mode, "listen");
      assert.deepEqual(call.listen ?? [], []);
      assert.deepEqual(call.coach ?? [], []);
      assert.deepEqual(call.present_agents ?? [], []);
    },
  );
});

function switchLinesState({ line, target, calls = [], callbacks = [] }) {
  const l1 = {
    id: "l1", name: "l1", skill: "triage", priority: 0, max_wait_seconds: 600,
    max_waiting: null, overflow_queue_id: null, business_hours: null, ...line,
  };
  const l2 = target;
  return {
    lines: l2 ? [l1, l2] : [l1],
    agents: [
      {
        id: "a1", display_name: "a1", status: "Available", signed_in: true,
        browser_present: true, active: true, skills: [{ skill: "triage", proficiency: 9 }, { skill: "intake", proficiency: 5 }],
        ready_since: iso(T0),
      },
    ],
    calls: calls.map((call, index) => ({
      id: `c${index + 1}`, state: "ivr", caller_number: `+1415555010${index}`, caller_label: "Riley",
      destination_number: "+13125550100", queue_id: null, line_id: null, skill: null, priority: null,
      created_at: iso(T0), ...call,
    })),
    callbacks: callbacks.map((callback, index) => ({
      id: `cb${index + 1}`, phone: "+14155550199", name: "Riley", reason: "Callback requested",
      queue_id: "l1", skill: "triage", source: "caller_id", source_call_id: null, scheduled_at: null,
      status: "pending", call_id: null, agent_id: null, disposition: null, last_error: null,
      waiting_since: iso(T0), order_since: null, next_try_at: null, attempts: 0, asked_count: 1,
      claimed_at: null, offered_agent_id: null, offer_expires_at: null, skipped_agent_ids: [],
      skipped_until: null, created_at: iso(T0), updated_at: iso(T0), started_at: null, ended_at: null,
      ...callback,
    })),
  };
}

test("switch: CC_BUSY_LINES off keeps live rules (no limits, waiting key, typed digits, retries); on adds them; off mid-flight keeps a queued caller moving", async () => {
  assert.equal(busyLinesEnabled({}), false);
  assert.equal(busyLinesEnabled({ CC_BUSY_LINES: "0" }), false);
  assert.equal(busyLinesEnabled({ CC_BUSY_LINES: "yes" }), false);
  assert.equal(busyLinesEnabled({ CC_BUSY_LINES: "1" }), true);
  assert.equal(busyLinesEnabled({ CC_BUSY_LINES: " 1 " }), true);
  const CLOSED = { days: [], open: "08:00", close: "18:00", timezone: "UTC" };
  const closedFull = { business_hours: CLOSED, max_waiting: 0, max_wait_seconds: 1 };
  const target = {
    id: "l2", name: "l2", skill: "intake", priority: 3, max_wait_seconds: 600,
    max_waiting: 0, overflow_queue_id: null, business_hours: null,
  };

  await withEnv({ CC_BUSY_LINES: "0" }, async () => {
    const routed = onRouteToLine(
      switchLinesState({ line: closedFull, calls: [{}] }),
      { callId: "c1", lineId: "l1", now: T0 },
    );
    assert.equal(routed.state.calls[0].state, "queued");
    assert.equal(routed.state.calls[0].queue_id, "l1");
    assert.equal(routed.events.some((event) => event.type === "line_closed"), false);
    assert.equal(
      routed.commands.some((command) => command.type === "say" && command.clips.includes("after_hours")),
      false,
    );

    const full = switchLinesState({
      line: closedFull,
      calls: [
        { state: "queued", queue_id: "l1", line_id: "l1", skill: "triage", waiting_since: iso(T0), wait_entered_at: iso(T0), overflow_count: 0 },
        {},
      ],
    });
    const fullRouted = onRouteToLine(full, { callId: "c2", lineId: "l1", now: T0 });
    assert.equal(fullRouted.state.calls[1].state, "queued");
    assert.equal(fullRouted.state.calls[1].queue_id, "l1");

    const after = afterHours(switchLinesState({ line: closedFull, calls: [{}] }), {
      callId: "c1", lineId: "l1", now: T0,
    });
    assert.equal(after.changed, false);
    assert.equal(after.commands.length, 0);

    const transferIn = enqueueTransferred(
      switchLinesState({ line: closedFull, calls: [{ state: "bridged" }] }),
      { callId: "c1", lineId: "l1", now: T0 },
    );
    assert.equal(transferIn.ok, true, JSON.stringify(transferIn));
    assert.equal(transferIn.state.calls[0].state, "queued");

    const queued = switchLinesState({
      line: closedFull,
      calls: [
        { state: "queued", queue_id: "l1", line_id: "l1", skill: "triage", waiting_since: iso(T0), wait_entered_at: iso(T0), overflow_count: 0 },
      ],
    });
    for (const digit of ["4", "1"]) {
      const ignored = onCallerKey(queued, { callId: "c1", digit, now: T0 });
      assert.equal(ignored.changed, false);
      assert.equal(ignored.state.callbacks.length, 0);
      assert.equal(ignored.commands.length, 0);
    }

    const typed = switchLinesState({
      line: closedFull,
      calls: [{
        state: "queued", queue_id: "l1", line_id: "l1", skill: "triage", caller_number: null,
        waiting_since: iso(T0), wait_entered_at: iso(T0), overflow_count: 0,
        typed_mode: "entry", typed_digits: "415", typed_deadline: iso(T0 + 8000),
      }],
    });
    const typedFour = onCallerKey(typed, { callId: "c1", digit: "4", now: T0 });
    assert.equal(typedFour.changed, false);
    assert.equal(typedFour.state.calls[0].typed_digits, "415");

    const callbackState = switchLinesState({ line: closedFull, callbacks: [{}] });
    const claimed = claimCallback(callbackState, { callbackId: "cb1", agentId: "a1", now: T0 });
    assert.equal(claimed.ok, true, JSON.stringify(claimed));
    assert.equal(claimed.commands[0].type, "dialCallback");

    const waited = tick(
      switchLinesState({
        line: { ...closedFull, overflow_queue_id: "l2" },
        target,
        calls: [
          {
            state: "queued", queue_id: "l1", line_id: "l1", skill: "triage", priority: 0,
            waiting_since: iso(T0 - 120000), wait_entered_at: iso(T0 - 50000),
            queue_entered_at: iso(T0 - 50000),
            last_offer_clip_at: iso(T0 - 40000), last_clip_at: iso(T0 - 40000), overflow_count: 0,
          },
        ],
      }),
      T0,
    );
    assert.equal(waited.state.calls[0].queue_id, "l2");
    assert.equal(waited.state.calls[0].line_id, "l2");
    assert.ok(waited.events.some((event) => event.type === "overflowed"));
    assert.ok(
      waited.commands.some(
        (command) =>
          command.type === "speak_line" &&
          command.text === "Please hold while we connect you with l2.",
      ),
    );
    assert.equal(
      waited.commands.some((command) => Array.isArray(command.clips) && command.clips.includes("apology")),
      false,
    );
  });

  await withEnv({ CC_BUSY_LINES: "1", CC_CALLBACKS: "1" }, async () => {
    const closedRoute = onRouteToLine(
      switchLinesState({ line: closedFull, calls: [{}] }),
      { callId: "c1", lineId: "l1", now: T0 },
    );
    assert.equal(closedRoute.state.calls[0].line_result, "line_closed");
    assert.ok(closedRoute.commands[2].clips.includes("after_hours"));

    const fullRoute = onRouteToLine(
      switchLinesState({
        line: { max_waiting: 1 },
        calls: [
          { state: "queued", queue_id: "l1", line_id: "l1", skill: "triage", waiting_since: iso(T0), wait_entered_at: iso(T0), overflow_count: 0 },
          {},
        ],
      }),
      { callId: "c2", lineId: "l1", now: T0 },
    );
    assert.equal(fullRoute.state.calls[1].line_result, "line_full");

    const after = afterHours(switchLinesState({ line: closedFull, calls: [{}] }), {
      callId: "c1", lineId: "l1", now: T0,
    });
    assert.equal(after.state.calls[0].line_result, "line_closed");

    const queued = switchLinesState({
      line: closedFull,
      calls: [
        { state: "queued", queue_id: "l1", line_id: "l1", skill: "triage", waiting_since: iso(T0), wait_entered_at: iso(T0), overflow_count: 0 },
      ],
    });
    const four = onCallerKey(queued, { callId: "c1", digit: "4", now: T0 });
    assert.equal(four.state.callbacks.length, 1);

    const closedClaim = claimCallback(switchLinesState({ line: closedFull, callbacks: [{}] }), {
      callbackId: "cb1", agentId: "a1", now: T0,
    });
    assert.equal(closedClaim.error, "line closed");
    const orderClaim = claimCallback(switchLinesState({ callbacks: [{}] }), {
      callbackId: "cb1", agentId: "a1", now: T0,
    });
    assert.equal(orderClaim.error, "not due");

    const closedTransfer = enqueueTransferred(
      switchLinesState({ line: closedFull, calls: [{ state: "bridged" }] }),
      { callId: "c1", lineId: "l1", now: T0 },
    );
    assert.equal(closedTransfer.reason, "closed");
  });

  await withEnv({ CC_BUSY_LINES: "1" }, async () => {
    const routed = onRouteToLine(
      switchLinesState({ line: { ...closedFull, business_hours: null, max_waiting: null }, calls: [{}] }),
      { callId: "c1", lineId: "l1", now: T0 },
    );
    assert.equal(routed.state.calls[0].state, "queued");
    // Turn the switch off while the caller is waiting on a line that is now
    // closed and full. The caller keeps moving and new transfers enter.
    delete process.env.CC_BUSY_LINES;
    const waiting = {
      ...routed.state,
      lines: [
        { ...routed.state.lines[0], ...closedFull, overflow_queue_id: "l2" },
        target,
      ],
      calls: routed.state.calls.map((call) => ({ ...call, queue_entered_at: iso(T0 - 50000) })),
    };
    const ticked = tick(waiting, T0 + 10000);
    assert.equal(ticked.state.calls[0].state, "queued");
    assert.equal(ticked.state.calls[0].queue_id, "l2");
    assert.ok(
      ticked.commands.some(
        (command) =>
          command.type === "speak_line" &&
          command.callId === "c1" &&
          command.text === "Please hold while we connect you with l2.",
      ),
    );
    const moved = enqueueTransferred(
      { ...waiting, calls: [...waiting.calls, { id: "c2", state: "bridged", queue_id: null, caller_number: "+14155550155" }] },
      { callId: "c2", lineId: "l1", now: T0 },
    );
    assert.equal(moved.ok, true, JSON.stringify(moved));
  });

  const records = {
    settings: {},
    "queue:q1": { id: "q1", max_wait_seconds: 60, overflow_queue_id: "q2" },
    "queue:q2": { id: "q2" },
    "call:c1": {
      id: "c1", state: "queued", queue_id: "q1",
      waiting_since: iso(T0 - 120000), created_at: iso(T0 - 120000),
    },
  };
  await withEnv({ CC_BUSY_LINES: "1" }, async () => {
    assert.ok(callDeadlines(records).some((deadline) => deadline.kind === "queue_max_wait"));
  });
  await withEnv({ CC_BUSY_LINES: "0" }, async () => {
    assert.equal(callDeadlines(records).some((deadline) => deadline.kind === "queue_max_wait"), true);
    assert.equal(TRANSFER_EVENT_TYPES.length > 0, true);
  });
});
