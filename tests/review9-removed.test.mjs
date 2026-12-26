import test from "node:test";
import assert from "node:assert/strict";

process.env.CC_LOCAL_DB_PATH = ":memory:";
process.env.CC_PERSON_LOGIN = "1";
for (const key of [
  "TELNYX_API_KEY",
  "TELNYX_PUBLIC_KEY",
  "TELNYX_LITELLM_API_KEY",
  "TELNYX_FAX_APPLICATION_ID",
  "TELNYX_MESSAGING_PROFILE_ID",
  "CC_RECORDING_BUCKET",
  "CC_RECORDING_REGION",
  "CC_RECORDING_ENDPOINT",
]) {
  delete process.env[key];
}

const { sql } = await import("../lib/db.mjs");
const { MemoryStore } = await import("../lib/center/store.mjs");
const { openCenter } = await import("../lib/center/center.mjs");
const { productionPlans } = await import("../lib/center/plans.mjs");
const { seedCallRecords } = await import("../lib/center/calls.mjs");
const { answerQuestion } = await import("../lib/center/questions.mjs");
const { decidePress } = await import("../lib/center/press.mjs");
const { SqliteHistoryStore } = await import("../lib/history/store.mjs");
const { createHistoryWriter } = await import("../lib/history/writer.mjs");
const { handleVoiceWebhook } = await import("../lib/center/webhooks.mjs");
const { newRecordingRow, insertRecordingRow } = await import("../lib/recording/calls.mjs");
const { handleRecordingSaved } = await import("../lib/recording/files.mjs");
const { mergeSnapshotWithFinished } = await import("../lib/ui-state.mjs");

// Keep the fixture clock near real time: sessions expire after 12 hours.
const NOW = Date.now();
const iso = (ms) => new Date(ms).toISOString();
const BUCKET_ENV = {
  CC_RECORDING_BUCKET: "care-bucket",
  CC_RECORDING_REGION: "us-central-1",
  CC_RECORDING_ENDPOINT: "https://storage.example",
  TELNYX_API_KEY: "test-key",
};

function finishedRecords() {
  const seeded = seedCallRecords({ mode: "demo", softphone: false, autoRing: false });
  const created = iso(NOW - 120_000);
  const connected = iso(NOW - 110_000);
  const ended = iso(NOW - 30_000);
  seeded["call:c_fin"] = {
    id: "c_fin",
    state: "ended",
    direction: "inbound",
    queue_id: "q_intake",
    caller_number: "+12025550150",
    caller_label: "Fictional Fin",
    contact_id: "ctc_alvarez",
    agent_id: "agt_maya",
    destination_number: "+12028675300",
    created_at: created,
    queue_entered_at: created,
    connected_at: connected,
    ended_at: ended,
    disposition: "Resolved",
    wrap_notes: "Made-up wrap note for review 9d",
    staff_audio: "pstn",
    recording: {
      id: "rec_fin",
      status: "ended",
      staff_paused: false,
      hold_paused: false,
      wanted: false,
      attempts: 0,
      started_at: connected,
      leg: "cc_fin",
    },
    parts: [
      { id: "p_fin", agent_id: "agt_maya", seq: 1, started_at: connected, ended_at: ended, outcome: "Resolved" },
    ],
  };
  seeded["leg:l_fin"] = {
    id: "l_fin",
    work_item_id: "c_fin",
    leg_role: "customer",
    call_control_id: "cc_fin",
    call_session_id: "sess_fin",
    state: "ended",
    created_at: created,
  };
  return seeded;
}

async function removeFinishedCall() {
  const center = await openCenter({
    store: new MemoryStore({ records: finishedRecords() }),
    plans: productionPlans(),
    clock: () => NOW,
  });
  const admin = await center.submit({
    type: "access.firstAdmin",
    username: "avery.admin",
    display_name: "Avery Admin",
    staff_id: "agt_maya",
    password_hash: "hash-avery",
    password_salt: "salt-avery",
  });
  assert.equal(admin.result?.ok, true, JSON.stringify(admin.result));
  const sessionId = admin.result.session_id;

  // The tick moves the finished call to a pending history row and removes live records.
  await center.submit({ id: "evt-9d-tick", type: "call.tick", internal: true, now: NOW });
  let records = center.read();
  assert.equal(records["call:c_fin"], undefined);
  assert.ok(records["history:c_fin"], "finished call is pending history before the write");
  assert.equal(records["leg:l_fin"], undefined);

  const historyStore = new SqliteHistoryStore();
  const writer = createHistoryWriter({
    center: {
      submit: (event) => center.submit(event),
      ask: (name, args) =>
        answerQuestion({ center, historyStore, clock: () => NOW }, name, args),
    },
    store: historyStore,
    clock: () => NOW,
  });
  const written = await writer.runOnce(NOW);
  assert.ok(written.removed >= 1, JSON.stringify(written));
  records = center.read();
  assert.equal(records["history:c_fin"], undefined, "pending history row is removed after the write");

  const ctx = {
    center,
    historyStore,
    switches: () => ({}),
    clock: () => NOW,
    env: {},
  };
  return { center, historyStore, ctx, sessionId };
}

test("review9 d: a finished call removed after the history write still answers History, Recent, Today and wrap-up reads", async () => {
  await sql("delete from call_recordings");
  const { center, historyStore, ctx, sessionId } = await removeFinishedCall();
  const viewer = { role: "admin" };

  // History: the removed call and its legs come from the history store.
  const all = await answerQuestion(ctx, "finishedState", { viewer });
  const found = all.calls.find((call) => call.id === "c_fin");
  assert.ok(found, "History must still show the removed finished call");
  assert.equal(found.wrap_notes, "Made-up wrap note for review 9d");
  assert.ok(all.legs.some((leg) => leg.id === "l_fin"), "History legs survive the removal");

  // "Recent calls" and "Today": the since scope and snapshot include it.
  const since = new Date(NOW - 3600_000).toISOString();
  const recent = await answerQuestion(ctx, "finishedState", { viewer, since });
  assert.ok(recent.calls.some((call) => call.id === "c_fin"));
  const withHistory = await answerQuestion(ctx, "snapshotWithHistory", { viewer });
  assert.ok(withHistory.calls.some((call) => call.id === "c_fin"));
  const merged = mergeSnapshotWithFinished(
    await answerQuestion(ctx, "state", { viewer, light: true }).then((s) => s.snapshot),
    [recent],
  );
  const todayCall = merged.calls.find((call) => call.id === "c_fin");
  assert.ok(todayCall);
  assert.equal(todayCall.agent_id, "agt_maya");
  assert.ok(todayCall.connected_at && todayCall.ended_at, "Today's numbers need connected and ended times");

  // Contact scope and call-with-legs reads also find it in history.
  const contact = await answerQuestion(ctx, "finishedState", {
    viewer,
    contact: "ctc_alvarez",
  });
  assert.ok(contact.calls.some((call) => call.id === "c_fin"));
  const withLegs = await answerQuestion(ctx, "callWithLegs", { callId: "c_fin" });
  assert.equal(withLegs.call.wrap_notes, "Made-up wrap note for review 9d");
  assert.equal(withLegs.legs[0].id, "l_fin");

  // Wrap-up notes after the end: a late draft save is refused as finished,
  // not treated as an unknown call and never written back into the records.
  const before = center.version;
  const refused = await decidePress(ctx, {
    sessionId,
    action: "call:own",
    event: { type: "draft.save", callId: "c_fin", notes: "late note", outcome: "Resolved" },
  });
  assert.equal(refused.answer.ok, false);
  assert.equal(refused.answer.status, 409);
  assert.equal(refused.answer.code, "CALL_DISPOSED");
  assert.equal(center.version, before, "a refused late draft must not save a turn");
  assert.equal(
    Object.keys(center.read()).some((key) => key.startsWith("draft:c_fin:")),
    false,
  );

  // Late voice webhook for the removed call never resurrects or rewrites it.
  const hangup = await handleVoiceWebhook(center, {
    data: {
      id: "evt-9d-late-hangup",
      event_type: "call.hangup",
      payload: {
        call_control_id: "cc_fin",
        call_leg_id: "leg_fin",
        call_session_id: "sess_fin",
        hangup_cause: "normal_clearing",
      },
    },
  });
  assert.equal(hangup.ok, true);
  const afterWebhook = center.read();
  assert.equal(afterWebhook["call:c_fin"], undefined);
  assert.equal(afterWebhook["history:c_fin"], undefined);
  const stillFinished = await answerQuestion(ctx, "finishedState", { viewer });
  assert.equal(stillFinished.calls.filter((call) => call.id === "c_fin").length, 1);

  // Late recording webhook with only the removed leg's control id still
  // gives the recording the right call instead of dropping it as unknown.
  await insertRecordingRow(
    newRecordingRow({
      id: "rec_late_9d",
      callId: "c_fin",
      settings: { transcriptsEnabled: false, retentionDays: 30, transcribeEngine: "review9" },
      now: NOW - 10_000,
    }),
  );
  const saved = await handleRecordingSaved(
    {
      call_control_id: "cc_fin",
      recording_started_at: iso(NOW - 110_000),
      recording_ended_at: iso(NOW - 30_000),
      recording_urls: { wav: "s3://care-bucket/recordings/review9d.wav" },
    },
    { env: BUCKET_ENV, now: NOW },
  );
  assert.equal(saved.saved, true, JSON.stringify(saved));
  const rows = await sql("select call_id, status, bucket_path from call_recordings where id = $1", [
    "rec_late_9d",
  ]);
  assert.equal(rows[0]?.call_id, "c_fin");
  assert.equal(rows[0]?.status, "completed");
  assert.equal(rows[0]?.bucket_path, "recordings/review9d.wav");

  // The way back still has the call after removal.
  const stored = await historyStore.read(["c_fin"]);
  assert.equal(stored.length, 1);
  assert.equal(stored[0].call.wrap_notes, "Made-up wrap note for review 9d");
  assert.equal(stored[0].legs[0].id, "l_fin");
});
