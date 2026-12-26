import test from "node:test";
import assert from "node:assert/strict";
import { sql } from "../lib/db.mjs";
import {
  ensureRuntime,
  getEngine,
  handleVoiceWebhook,
  mutate,
  resetRuntimeForTests,
} from "./helpers/center-harness.mjs";

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// Agreed budget for one ordinary completed call on the live database.
// Raised from 8 KiB to 9 KiB when reports began saving compact per-call facts
// (about 700 bytes) with each call so reports never read full call data; the
// call row itself still adds about 7.9 KiB.
const AGREED_BYTES_PER_CALL = 9 * 1024;

async function logicalBytes() {
  const tables = await sql(
    "select name from sqlite_master where type = 'table' and name not like 'sqlite_%' order by name",
  );
  let total = 0;
  for (const { name } of tables) {
    const columns = await sql(`pragma table_info(${name})`);
    if (columns.length === 0) continue;
    const width = columns
      .map((column) => `length(cast(coalesce(${column.name}, '') as blob))`)
      .join(" + ");
    const rows = await sql(`select coalesce(sum(${width}), 0) as bytes from ${name}`);
    total += Number(rows[0]?.bytes ?? 0);
  }
  return total;
}

test("one ordinary call adds no more than the agreed database bytes", async () => {
  await resetRuntimeForTests();
  try {
    await ensureRuntime();
    // Establish the persisted baseline so the seeded roster/config is not counted as call growth.
    await mutate((engine) => engine.updateSettings({ autoRing: false }));
    await sql("delete from webhook_events");
    const before = await logicalBytes();

    const started = await handleVoiceWebhook({
      data: {
        id: "evt-growth-init",
        event_type: "call.initiated",
        payload: {
          call_control_id: "cc-growth-1",
          direction: "incoming",
          from: "+14155550181",
          to: "+12028675300",
        },
      },
    });
    assert.equal(started.ok, true);
    const gather = await handleVoiceWebhook({
      data: {
        id: "evt-growth-gather",
        event_type: "call.gather.ended",
        payload: { call_control_id: "cc-growth-1", digits: "1", status: "valid" },
      },
    });
    assert.equal(gather.ok, true);
    const call = getEngine().callById(started.sessionId);
    await mutate((engine) => engine.answerQueued("agt_maya", call.id));
    await sleep(1300);
    assert.equal(getEngine().callById(call.id).state, "bridged");
    await mutate((engine) => engine.hangup(call.id));
    await mutate((engine) => engine.dispose(call.id, "Resolved", "ordinary call note"));

    // Typical post-call Telnyx noise events with large payloads must add nothing.
    for (const type of ["conference.floor.changed", "call.recording.saved", "call.analyzed"]) {
      const noise = await handleVoiceWebhook({
        data: {
          id: `evt-growth-${type}`,
          event_type: type,
          payload: { call_control_id: "cc-growth-1", transcript: "x".repeat(4000) },
        },
      });
      assert.equal(noise.ok, true);
    }

    const after = await logicalBytes();
    const added = after - before;
    assert.ok(
      added <= AGREED_BYTES_PER_CALL,
      `one ordinary call added ${added} bytes; agreed limit is ${AGREED_BYTES_PER_CALL}`,
    );
    assert.equal(added > 0, true);
    const payloads = await sql("select count(*) as count from webhook_events where payload is not null");
    assert.equal(Number(payloads[0].count), 0);
    const ignoredRows = await sql(
      "select count(*) as count from webhook_events where event_type in ('conference.floor.changed', 'call.recording.saved', 'call.analyzed')",
    );
    assert.equal(Number(ignoredRows[0].count), 0);
  } finally {
    await resetRuntimeForTests();
  }
});
