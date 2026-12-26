import test from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { createLocalAdapter, runChangeover } from "../scripts/changeover.mjs";
import { runChangeoverBack } from "../scripts/changeover-back.mjs";
import { runHostedExport } from "../scripts/changeover-hosted.mjs";
import { RECORD_TRANSFER_FORMAT, recordsHash } from "../lib/center/edge/transfer-records.mjs";
import { cleanupDir, createOldDatabase, FIXTURE_NOW, tempDir } from "./changeover-fixture.mjs";

const AS_OF = new Date(FIXTURE_NOW).toISOString();
const LIVE_CALL = {
  id: "call_live_1",
  direction: "inbound",
  state: "connected",
  queue_id: "q_intake",
  agent_id: "agt_maya",
  caller_number: "+14155550155",
  connected_at: "2026-12-24T12:35:00.000Z",
  updated_at: "2026-12-24T12:36:00.000Z",
};

function isLiveCallsPresent(error) {
  return error?.code === "LIVE_CALLS_PRESENT" || /LIVE_CALLS_PRESENT/.test(String(error?.message));
}

async function withChangedOverDb(prefix, fn) {
  const dir = tempDir(prefix);
  const path = join(dir, "live-after.sqlite");
  createOldDatabase(path);
  const adapter = createLocalAdapter(path);
  try {
    await runChangeover({ adapter, apply: true, asOf: AS_OF });
    return await fn(adapter, path);
  } finally {
    await adapter.close();
    cleanupDir(dir);
  }
}

test("review6 part 4: changeover-back refuses while a live call remains in Center records", async () => {
  await withChangedOverDb("review6-p4-back-live-", async (adapter) => {
    await adapter.batch([
      {
        sql: "insert into center_records (key, value, updated_at) values ('call:call_live_1', ?, now())",
        params: [JSON.stringify(LIVE_CALL)],
      },
    ]);
    await assert.rejects(
      () => runChangeoverBack({ adapter, apply: true }),
      isLiveCallsPresent,
      "RUNBOOK D.1 says changeover-back refuses with LIVE_CALLS_PRESENT if any call or wrap-up remains",
    );
  });
});

test("review6 part 4: changeover-hosted export refuses while a live call remains in the Center", async () => {
  const records = { "call:call_live_1": LIVE_CALL };
  const door = {
    async submitRaw(event) {
      assert.equal(event.type, "records.export");
      return {
        version: 7,
        result: {
          format: RECORD_TRANSFER_FORMAT,
          count: 1,
          hash: recordsHash(records),
          records,
        },
      };
    },
  };
  await assert.rejects(
    () => runHostedExport({ door }),
    isLiveCallsPresent,
    "RUNBOOK D.1 says changeover-hosted export/import refuse with LIVE_CALLS_PRESENT if any call or wrap-up remains",
  );
  const looked = await runHostedExport({ door, withLiveCalls: true });
  assert.equal(looked.count, 1);
  assert.deepEqual(looked.liveCalls, ["call:call_live_1"]);
});
