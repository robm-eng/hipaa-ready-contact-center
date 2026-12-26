import test from "node:test";
import assert from "node:assert/strict";
import { createHistoryWriter } from "../lib/history/writer.mjs";
import { senderNextAlarm } from "../lib/center/edge/sender-wiring.mjs";

const START = 1_700_000_000_000;

function makeWriter({ fail = true } = {}) {
  let now = START;
  let down = fail;
  const pending = [
    { id: "call_1", kind: "call", finishedAt: 1, call: { id: "call_1" }, legs: [] },
  ];
  const rows = new Map();
  const warnings = [];
  let asks = 0;
  const center = {
    async ask(name) {
      if (name !== "pendingHistory") throw new Error(`unexpected ask ${name}`);
      asks += 1;
      return pending.map((row) => ({ ...row }));
    },
    async submit(event) {
      if (event?.type !== "history.written") throw new Error("unexpected submit");
      const removed = event.written.length;
      pending.splice(0, removed);
      return { result: { removed } };
    },
  };
  const store = {
    async write(entries) {
      if (down) {
        throw Object.assign(new Error("database unavailable"), {
          code: "HISTORY_DOWN",
          status: 503,
        });
      }
      for (const entry of entries) rows.set(entry.id, JSON.parse(JSON.stringify(entry)));
    },
    async read(ids) {
      if (down) {
        throw Object.assign(new Error("database unavailable"), {
          code: "HISTORY_DOWN",
          status: 503,
        });
      }
      return ids
        .map((id) => rows.get(id))
        .filter(Boolean)
        .map((entry) => JSON.parse(JSON.stringify(entry)));
    },
  };
  const writer = createHistoryWriter({
    center,
    store,
    clock: () => now,
    logger: {
      warn(code, extra) {
        warnings.push({ event: code, ...(extra ?? {}) });
      },
    },
  });
  return {
    writer,
    warnings,
    get now() {
      return now;
    },
    set now(value) {
      now = value;
    },
    get asks() {
      return asks;
    },
    setDown(value) {
      down = value;
    },
    pendingCount() {
      return pending.length;
    },
  };
}

test("history retry: failures back off 1 s doubling to 5 min, log message and status, no re-read before retry", async () => {
  const box = makeWriter();
  const waits = [1000, 2000, 4000, 8000, 16000, 32000, 64000, 128000, 256000, 300000, 300000];
  let at = START;
  for (const wait of waits) {
    box.now = at;
    const result = await box.writer.due(at);
    assert.equal(result.failed, 1, `failed at ${at - START}`);
    const next = box.writer.nextAt(at);
    assert.equal(next, at + wait, `retry wait ${wait}`);
    const asksBefore = box.asks;
    for (const early of [1, wait - 1]) {
      if (early <= 0 || early >= wait) continue;
      const skipped = await box.writer.due(at + early);
      assert.deepEqual(skipped, { written: 0, removed: 0, failed: 0 });
      assert.equal(box.asks, asksBefore, "pending rows are not read again before the retry");
    }
    at += wait;
  }
  const writeWarnings = box.warnings.filter((entry) => entry.event === "history_write_failed");
  assert.equal(writeWarnings.length, waits.length);
  assert.equal(writeWarnings[0].message, "database unavailable");
  assert.equal(writeWarnings[0].status, 503);
  assert.equal(typeof writeWarnings[0].status, "number");

  // Success resets the backoff: the next failure starts again at 1 s.
  box.setDown(false);
  box.now = at;
  const recovered = await box.writer.due(at);
  assert.deepEqual(recovered, { written: 1, removed: 1, failed: 0 });
  assert.equal(box.writer.nextAt(at), null);
  assert.equal(box.pendingCount(), 0);

  box.now = at + 5000;
  const failedAgain = makeWriter();
  failedAgain.now = START;
  await failedAgain.writer.due(START);
  assert.equal(failedAgain.writer.nextAt(START), START + 1000);
});

test("history retry: Sender arming uses the history hook retry moment and failure backoff", () => {
  const at = START;
  const work = { hasCommands: false, hasHistory: true, nextAt: null };
  assert.equal(
    senderNextAlarm({
      now: at,
      work,
      historyHook: { hasWork: () => true, nextAt: () => at + 30_000 },
    }),
    at + 30_000,
    "history backoff moment is used instead of an immediate 1 s wake",
  );
  assert.equal(
    senderNextAlarm({
      now: at,
      work,
      historyHook: { hasWork: () => true, nextAt: () => null },
    }),
    at + 1000,
    "healthy pending history rows keep the normal 1 s check",
  );
  assert.equal(
    senderNextAlarm({
      now: at,
      work,
      info: { failureDelayMs: 4000, deferred: [{ id: "x", reason: "TELNYX_API_KEY" }], deferNextAt: at + 30_000 },
      historyHook: { hasWork: () => true, nextAt: () => at + 30_000 },
      recordingHook: { hasWork: () => true, nextAt: () => at + 5000 },
    }),
    at + 4000,
    "housekeeping failure backoff dominates other wake reasons",
  );
  assert.equal(
    senderNextAlarm({
      now: at,
      work: { hasCommands: false, hasHistory: false, nextAt: null },
      recordingHook: { hasWork: () => true, nextAt: () => at + 120_000 },
    }),
    at + 120_000,
    "recording hook retry moment is respected",
  );
  assert.equal(
    senderNextAlarm({
      now: at,
      work: { hasCommands: false, hasHistory: false, nextAt: null },
      recordingHook: { hasWork: () => true, nextAt: () => at + 200 },
    }),
    at + 1000,
    "never re-arms closer than 1 s",
  );
});
