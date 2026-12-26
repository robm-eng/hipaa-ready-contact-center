import test from "node:test";
import assert from "node:assert/strict";
import { MemoryStore } from "../lib/center/store.mjs";
import { openCenter } from "../lib/center/center.mjs";
import { callPlans, seedCallRecords } from "../lib/center/calls.mjs";
import { handleVoiceWebhook, webhookPlans } from "../lib/center/webhooks.mjs";
import { unsentCommands } from "../lib/center/outbox.mjs";
import { nextDeadline, tick } from "../lib/center/tick.mjs";
import { encodeClientState } from "../lib/client-state.mjs";

function voiceEvent(id, eventType, payload) {
  return { data: { id, event_type: eventType, payload } };
}

async function startCenter(settings = {}, extraRecords = {}) {
  let now = 1_800_000_000_000;
  const store = new MemoryStore({
    records: {
      ...seedCallRecords({
        settings: {
          autoRing: true,
          mode: "live",
          connectionId: "conn_webhook_order",
          fromNumber: "+12025550111",
          ...settings,
        },
      }),
      ...extraRecords,
    },
  });
  const center = await openCenter({
    store,
    plans: { ...callPlans(), ...webhookPlans() },
    clock: () => now,
  });
  return {
    center,
    now: () => now,
    advance(ms) {
      now += ms;
      return now;
    },
  };
}

test("out-of-order call.hangup before call.initiated leaves no live call or commands", async () => {
  const ctx = await startCenter();
  const cc = "cc-out-of-order-1";
  const hangup = await handleVoiceWebhook(
    ctx.center,
    voiceEvent("evt-ooh-hang-1", "call.hangup", {
      call_control_id: cc,
      hangup_cause: "normal_clearing",
    }),
  );
  assert.equal(hangup.ok, true);
  assert.equal(hangup.ignored, true);

  const recordsAfterHangup = ctx.center.read();
  const tombstone = recordsAfterHangup[`tombstone:${cc}`];
  assert.ok(tombstone, "unknown hangup stores a tombstone keyed by call_control_id");
  assert.equal(tombstone.callControlId, cc);
  assert.equal(tombstone.expiresAt, ctx.now() + 10 * 60 * 1000);

  const initiated = await handleVoiceWebhook(
    ctx.center,
    voiceEvent("evt-ooh-init-1", "call.initiated", {
      call_control_id: cc,
      direction: "incoming",
      from: "+12025550181",
      to: "+12025550111",
    }),
  );
  assert.equal(initiated.ok, true);
  assert.equal(initiated.sessionId, undefined);
  const after = ctx.center.read();
  assert.equal(
    Object.keys(after).some((key) => key.startsWith("call:")),
    false,
    "no live call is created for a tombstoned control id",
  );
  assert.equal(
    unsentCommands(after).some((row) =>
      ["answer", "gather", "dial", "bridge"].includes(row.command),
    ),
    false,
    "no IVR or offer command is sent for a tombstoned control id",
  );
  assert.equal(after[`tombstone:${cc}`]?.expiresAt, tombstone.expiresAt);
});

test("a hangup for a disposed call already in history does not store a tombstone", async () => {
  const cc = "cc-history-ended-1";
  const ctx = await startCenter(
    {},
    {
      "history:call-history-1": {
        id: "call-history-1",
        call: { id: "call-history-1", state: "ended" },
        legs: [
          {
            id: "leg-history-1",
            work_item_id: "call-history-1",
            leg_role: "customer",
            call_control_id: cc,
            state: "ended",
          },
        ],
        finishedAt: 1_800_000_000_000,
      },
    },
  );
  const before = ctx.center.version;
  const late = await handleVoiceWebhook(
    ctx.center,
    voiceEvent("evt-history-hang-1", "call.hangup", {
      call_control_id: cc,
      hangup_cause: "normal_clearing",
    }),
  );
  assert.equal(late.ok, true);
  assert.equal(late.ignored, true);
  assert.equal(ctx.center.read()[`tombstone:${cc}`], undefined);
  assert.equal(ctx.center.version, before, "late hangup for a disposed call saves nothing");
});

test("expired hangup tombstones are a tick deadline and are pruned", async () => {
  const ctx = await startCenter();
  const cc = "cc-out-of-order-2";
  await handleVoiceWebhook(
    ctx.center,
    voiceEvent("evt-ooh-hang-2", "call.hangup", {
      call_control_id: cc,
      hangup_cause: "normal_clearing",
    }),
  );
  await handleVoiceWebhook(
    ctx.center,
    voiceEvent("evt-ooh-init-2", "call.initiated", {
      call_control_id: cc,
      direction: "incoming",
      from: "+12025550182",
      to: "+12025550111",
    }),
  );
  const records = ctx.center.read();
  const tombstone = records[`tombstone:${cc}`];
  const deadline = nextDeadline(records, ctx.now());
  assert.equal(deadline.kind, "webhook_tombstone");
  assert.equal(deadline.at, tombstone.expiresAt);

  ctx.advance(tombstone.expiresAt - ctx.now());
  const result = await tick(ctx.center, ctx.now());
  assert.equal(result.ran, true);
  assert.equal(ctx.center.read()[`tombstone:${cc}`], undefined);
  assert.equal(nextDeadline(ctx.center.read(), ctx.now()), null);
});

test("a dial result for a tombstoned control id does not attach to a live call", async () => {
  const ctx = await startCenter();
  const initiated = await handleVoiceWebhook(
    ctx.center,
    voiceEvent("evt-attach-init-1", "call.initiated", {
      call_control_id: "cc-attach-cust-1",
      direction: "incoming",
      from: "+12025550184",
      to: "+12025550111",
    }),
  );
  const callId = initiated.sessionId;
  await handleVoiceWebhook(
    ctx.center,
    voiceEvent("evt-attach-gather-1", "call.gather.ended", {
      call_control_id: "cc-attach-cust-1",
      digits: "1",
      status: "valid",
    }),
  );
  assert.equal(ctx.center.read()[`call:${callId}`].state, "agent_ringing");

  const cc = "cc-attach-agent-dead";
  await handleVoiceWebhook(
    ctx.center,
    voiceEvent("evt-attach-hang-1", "call.hangup", {
      call_control_id: cc,
      hangup_cause: "normal_clearing",
    }),
  );
  assert.ok(ctx.center.read()[`tombstone:${cc}`]);

  const attach = await ctx.center.submit({
    type: "call.attachControlId",
    sessionId: callId,
    role: "agent",
    callControlId: cc,
  });
  assert.equal(attach.result.ok, true);
  assert.equal(attach.result.tombstoned, true);
  const records = ctx.center.read();
  const legs = Object.values(records).filter(
    (value) => value?.work_item_id === callId && value?.leg_role === "agent",
  );
  assert.equal(
    legs.some((leg) => leg.call_control_id === cc),
    false,
    "dead control id is not attached to the agent leg",
  );
  const call = records[`call:${callId}`];
  assert.notEqual(call?.agent_id, "agt_maya");
  assert.equal(records["agent:agt_maya"].status, "Available");
});

test("a late call.answered before call.initiated still answers the agent leg", async () => {
  const ctx = await startCenter();
  const initiated = await handleVoiceWebhook(
    ctx.center,
    voiceEvent("evt-answer-init-1", "call.initiated", {
      call_control_id: "cc-answer-cust-1",
      direction: "incoming",
      from: "+12025550183",
      to: "+12025550111",
    }),
  );
  const callId = initiated.sessionId;
  await handleVoiceWebhook(
    ctx.center,
    voiceEvent("evt-answer-gather-1", "call.gather.ended", {
      call_control_id: "cc-answer-cust-1",
      digits: "1",
      status: "valid",
    }),
  );
  const clientState = encodeClientState({ role: "agent", sessionId: callId });
  const answered = await handleVoiceWebhook(
    ctx.center,
    voiceEvent("evt-answer-agent-1", "call.answered", {
      call_control_id: "cc-answer-agent-1",
      client_state: clientState,
    }),
  );
  assert.equal(answered.ok, true);
  assert.equal(answered.awaitingAcceptance, true);
  assert.equal(ctx.center.read()[`call:${callId}`].state, "agent_answered");
  const lateInit = await handleVoiceWebhook(
    ctx.center,
    voiceEvent("evt-answer-agent-init-1", "call.initiated", {
      call_control_id: "cc-answer-agent-1",
      direction: "outgoing",
      client_state: clientState,
    }),
  );
  assert.equal(lateInit.ok, true);
  assert.equal(lateInit.duplicate, true);
  assert.equal(ctx.center.read()[`call:${callId}`].state, "agent_answered");
});
