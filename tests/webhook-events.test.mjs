import test from "node:test";
import assert from "node:assert/strict";
import { sql } from "../lib/db.mjs";
import {
  ensureRuntime,
  handleFaxWebhook,
  handleMessagingWebhook,
  handleVoiceWebhook,
  pruneWebhookEvents,
  resetRuntimeForTests,
} from "./helpers/center-harness.mjs";

const event = (id, eventType, payload = {}) => ({
  data: { id, event_type: eventType, payload },
});

test("voice webhook dedupes in Center, drops ignored event types, and a failed attempt is retried once", async () => {
  await resetRuntimeForTests();
  try {
    await ensureRuntime();
    const started = await handleVoiceWebhook(
      event("evt-b1-done", "call.initiated", {
        call_control_id: "cc-b1-done",
        direction: "incoming",
        from: "+14155550181",
        to: "+12028675300",
      }),
    );
    assert.equal(started.ok, true);
    // The Center dedupe record replaces the old webhook_events done row and
    // stores only the turn answer, never the raw webhook payload.
    const dedupeRows = await sql("select value from center_records where key = $1", [
      "dedupe:evt-b1-done",
    ]);
    assert.equal(dedupeRows.length, 1);
    const dedupe = JSON.parse(dedupeRows[0].value);
    assert.deepEqual(
      Object.keys(dedupe).sort(),
      ["at", "commandIds", "expiresAt", "result", "version"],
    );
    assert.equal(
      (await sql("select event_id from webhook_events where event_id = $1", ["evt-b1-done"])).length,
      0,
    );

    // Never-used event types are acknowledged but leave no dedupe record.
    const noise = event("evt-b1-noise", "conference.floor.changed", { call_control_id: "cc-b1-done" });
    const firstNoise = await handleVoiceWebhook(noise);
    const secondNoise = await handleVoiceWebhook(noise);
    assert.equal(firstNoise.ok, true);
    assert.equal(secondNoise.ok, true);
    assert.equal(
      (await sql("select key from center_records where key = $1", ["dedupe:evt-b1-noise"])).length,
      0,
    );

    // A failed attempt saves nothing and is not marked duplicate, so Telnyx's
    // retry runs it once; a third delivery is then a duplicate.
    const failing = event("evt-b1-failed", "call.initiated", {
      call_control_id: "cc-b1-failed",
      direction: "incoming",
      from: "+14155550182",
      to: "+12028675300",
    });
    const failure = await handleVoiceWebhook(failing, {
      hooks: {
        afterStore() {
          throw new Error("simulated_store_failure");
        },
      },
    });
    assert.equal(failure.status, 500);
    assert.equal(
      (await sql("select key from center_records where key = $1", ["dedupe:evt-b1-failed"])).length,
      0,
    );
    const retry = await handleVoiceWebhook(failing);
    assert.equal(retry.ok, true);
    assert.notEqual(retry.duplicate, true);
    const duplicate = await handleVoiceWebhook(failing);
    assert.equal(duplicate.ok, true);
    assert.equal(duplicate.duplicate, true);
    const legs = await sql(
      "select key from center_records where key like 'leg:%' and value like '%cc-b1-failed%'",
    );
    assert.equal(legs.length, 1);
    const calls = await sql(
      "select key from center_records where key like 'call:%' and value like '%+14155550182%'",
    );
    assert.equal(calls.length, 1);
  } finally {
    await resetRuntimeForTests();
  }
});

test("fax and messaging webhooks drop ignored types and store payload only while failed", async () => {
  await resetRuntimeForTests();
  try {
    await ensureRuntime();
    const ignoredFax = await handleFaxWebhook(event("evt-b1-fax-ignored", "fax.media.processed", { fax_id: "x" }));
    assert.equal(ignoredFax.ok, true);
    assert.equal(
      (await sql("select event_id from webhook_events where event_id = $1", ["evt-b1-fax-ignored"])).length,
      0,
    );

    const faxEvent = event("evt-b1-fax-fail", "fax.queued", {
      fax_id: "fax-b1-fail",
      from: "+12028675300",
      to: "+12127654300",
    });
    const faxFirst = await handleFaxWebhook(faxEvent, {
      hooks: {
        afterStore() {
          throw new Error("simulated_fax_failure");
        },
      },
    });
    assert.equal(faxFirst.status, 500);
    let rows = await sql("select status, payload from webhook_events where event_id = $1", ["evt-b1-fax-fail"]);
    assert.equal(rows[0].status, "failed");
    assert.equal(rows[0].payload.fax_id, "fax-b1-fail");
    const faxRetry = await handleFaxWebhook(faxEvent);
    assert.equal(faxRetry.ok, true);
    rows = await sql("select status, payload, attempts from webhook_events where event_id = $1", ["evt-b1-fax-fail"]);
    assert.equal(rows[0].status, "done");
    assert.equal(rows[0].payload, null);
    assert.equal(Number(rows[0].attempts), 2);

    const ignoredMessage = await handleMessagingWebhook(
      event("evt-b1-msg-ignored", "message.queued", { id: "msg-b1", to: [] }),
    );
    assert.equal(ignoredMessage.ok, true);
    assert.equal(
      (await sql("select event_id from webhook_events where event_id = $1", ["evt-b1-msg-ignored"])).length,
      0,
    );

    const messageEvent = event("evt-b1-msg-fail", "message.sent", {
      id: "msg-b1-fail",
      to: [{ phone_number: "+12127654300", status: "sent" }],
    });
    const messageFirst = await handleMessagingWebhook(messageEvent, {
      hooks: {
        afterStore() {
          throw new Error("simulated_message_failure");
        },
      },
    });
    assert.equal(messageFirst.status, 500);
    rows = await sql("select status, payload from webhook_events where event_id = $1", ["evt-b1-msg-fail"]);
    assert.equal(rows[0].status, "failed");
    assert.equal(rows[0].payload.id, "msg-b1-fail");
    const messageRetry = await handleMessagingWebhook(messageEvent);
    assert.equal(messageRetry.ok, true);
    rows = await sql("select status, payload from webhook_events where event_id = $1", ["evt-b1-msg-fail"]);
    assert.equal(rows[0].status, "done");
    assert.equal(rows[0].payload, null);
  } finally {
    await resetRuntimeForTests();
  }
});

test("webhook event cleanup deletes finished rows after 3 days and failed rows after 30 days in batches", async () => {
  await resetRuntimeForTests();
  try {
    await ensureRuntime();
    await sql("delete from webhook_events");
    const now = Date.now();
    const day = 86400 * 1000;
    const at = (msAgo) => new Date(now - msAgo).toISOString();
    const rows = [
      ["evt-b1-old-done", "done", at(4 * day), at(4 * day), null],
      ["evt-b1-old-processed", "processed", at(5 * day), at(5 * day), null],
      ["evt-b1-recent-done", "done", at(2 * day), at(2 * day), null],
      ["evt-b1-old-failed", "failed", at(31 * day), null, '{"secret":"x"}'],
      ["evt-b1-kept-failed", "failed", at(29 * day), null, '{"secret":"x"}'],
      ["evt-b1-old-pending", "pending", at(31 * day), null, null],
      ["evt-b1-kept-pending", "pending", at(29 * day), null, null],
    ];
    for (const [id, status, received, processed, payload] of rows) {
      await sql(
        "insert into webhook_events (event_id, source, event_type, status, attempts, received_at, processed_at, payload) values ($1, 'voice', 'call.initiated', $2, 1, $3, $4, $5)",
        [id, status, received, processed, payload],
      );
    }
    // Batches are small: one batch removes at most 2 rows in this test.
    const first = await pruneWebhookEvents(now, { maxBatches: 1, batchSize: 2 });
    assert.ok(first.deleted_done >= 1 && first.deleted_done <= 2);
    assert.equal(first.deleted_done + first.deleted_failed <= 4, true);

    const result = await pruneWebhookEvents(now, { maxBatches: 20, batchSize: 2 });
    assert.equal(result.deleted_done + first.deleted_done, 2);
    assert.equal(result.deleted_failed + first.deleted_failed, 2);
    const left = (await sql("select event_id from webhook_events order by event_id")).map((row) => row.event_id);
    assert.deepEqual(left, ["evt-b1-kept-failed", "evt-b1-kept-pending", "evt-b1-recent-done"]);

    // Two copies running cleanup at the same time are safe and share the work.
    await sql("delete from webhook_events");
    for (const id of ["evt-b1-a", "evt-b1-b", "evt-b1-c", "evt-b1-d"]) {
      await sql(
        "insert into webhook_events (event_id, source, event_type, status, attempts, received_at, processed_at) values ($1, 'voice', 'call.initiated', 'done', 1, $2, $2)",
        [id, at(4 * day)],
      );
    }
    const [copyA, copyB] = await Promise.all([
      pruneWebhookEvents(now, { maxBatches: 4, batchSize: 2 }),
      pruneWebhookEvents(now, { maxBatches: 4, batchSize: 2 }),
    ]);
    assert.equal(copyA.ok, true);
    assert.equal(copyB.ok, true);
    assert.equal((await sql("select event_id from webhook_events")).length, 0);
  } finally {
    await resetRuntimeForTests();
  }
});

test("webhook cleanup removes old event rows without touching Center dedupe or saved calls", async () => {
  await resetRuntimeForTests();
  try {
    await ensureRuntime();
    // Let the startup cleanup kickoff run on the empty table so it cannot race
    // the row inserted below.
    await new Promise((resolve) => setTimeout(resolve, 30));
    await sql("delete from webhook_events");
    const voice = event("evt-b1-cleanup-keep", "call.initiated", {
      call_control_id: "cc-b1-cleanup-keep",
      direction: "incoming",
      from: "+14155550184",
      to: "+12028675300",
    });
    const started = await handleVoiceWebhook(voice);
    assert.equal(started.ok, true);
    const ended = await handleVoiceWebhook(
      event("evt-b1-cleanup-end", "call.hangup", { call_control_id: "cc-b1-cleanup-keep" }),
    );
    assert.equal(ended.ok, true);
    const versionBefore = (await sql("select version from center_version where id = 'main'"))[0].version;
    const old = new Date(Date.now() - 4 * 86400 * 1000).toISOString();
    await sql(
      "insert into webhook_events (event_id, source, event_type, status, attempts, received_at, processed_at) values ($1, 'voice', 'call.initiated', 'done', 1, $2, $2)",
      ["evt-b1-save-old", old],
    );
    const pruned = await pruneWebhookEvents(Date.now(), { maxBatches: 4, batchSize: 2 });
    assert.equal(pruned.ok, true);
    assert.equal(pruned.deleted_done, 1);
    assert.equal(
      (await sql("select event_id from webhook_events where event_id = $1", ["evt-b1-save-old"])).length,
      0,
    );
    assert.equal(
      (await sql("select version from center_version where id = 'main'"))[0].version,
      versionBefore,
      "cleanup never writes Center state",
    );
    assert.equal(
      (await sql("select key from center_records where key = $1", ["dedupe:evt-b1-cleanup-keep"])).length,
      1,
    );
    const duplicate = await handleVoiceWebhook(voice);
    assert.equal(duplicate.duplicate, true);
  } finally {
    await resetRuntimeForTests();
  }
});

test("cleanup skips while a call is active so it never delays a call", async () => {
  await resetRuntimeForTests();
  try {
    await ensureRuntime();
    await sql("delete from webhook_events");
    const old = new Date(Date.now() - 4 * 86400 * 1000).toISOString();
    await sql(
      "insert into webhook_events (event_id, source, event_type, status, attempts, received_at, processed_at) values ($1, 'voice', 'call.initiated', 'done', 1, $2, $2)",
      ["evt-b1-busy-old", old],
    );
    const started = await handleVoiceWebhook(
      event("evt-b1-busy-call", "call.initiated", {
        call_control_id: "cc-b1-busy",
        direction: "incoming",
        from: "+14155550183",
        to: "+12028675300",
      }),
    );
    assert.equal(started.ok, true);
    const skipped = await pruneWebhookEvents(Date.now(), { maxBatches: 4, batchSize: 2 });
    assert.equal(skipped.ok, true);
    assert.equal(skipped.deleted_done, 0);
    assert.equal(skipped.deleted_failed, 0);
    const rows = await sql("select event_id from webhook_events where event_id = $1", ["evt-b1-busy-old"]);
    assert.equal(rows.length, 1);
  } finally {
    await resetRuntimeForTests();
  }
});
