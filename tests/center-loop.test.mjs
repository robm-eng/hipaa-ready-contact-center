import test from "node:test";
import assert from "node:assert/strict";
import { createRealActors, seedRecords } from "./helpers/center-actor-harness.mjs";

// The copy loop with the release switches: three already-due pending callbacks
// and no busy-lines ordering. One fake hour on the real actor classes.
test("loop-1 reproduction: three overdue callbacks for an hour stay quiet under release switches", async (t) => {
  const hour = 3_600_000;
  const world = await createRealActors({
    start: 1_700_000_000_000,
    switches: { CC_PERSON_LOGIN: "1", CC_TRANSFERS: "0", CC_BUSY_LINES: "0" },
    centerDelayMs: 50,
  });
  t.after(() => world.close());
  const start = world.platform.now;
  const records = seedRecords({ callbacks: ["c1", "c2", "c3"], at: start - 3_600_000 });
  await world.centerActor.submit({ type: "app.bootstrap", internal: true, records });
  world.platform.resetCounts();

  await world.platform.runFor(hour, { maxEvents: 2_000_000 });

  const centerAlarms = world.platform.alarmDeliveries.filter((e) => e.actor === "center").length;
  const senderAlarms = world.platform.alarmDeliveries.filter((e) => e.actor === "sender").length;
  const numbers = {
    centerAlarms,
    senderAlarms,
    alarms: centerAlarms + senderAlarms,
    kicks: world.senderKicks.length,
    centerCalls: world.centerCalls.length,
    senderRuns: world.senderRuns.length,
    maxSenderOverlap: world.maxSenderOverlap,
  };
  assert.ok(numbers.alarms <= 60, `hour alarms ${JSON.stringify(numbers)}`);
  assert.ok(numbers.kicks <= 60, `hour kicks ${JSON.stringify(numbers)}`);
  assert.ok(numbers.centerCalls <= 300, `hour center calls ${JSON.stringify(numbers)}`);
  assert.ok(numbers.maxSenderOverlap <= 1, `sender overlap ${JSON.stringify(numbers)}`);
  // Staff still see all three pending callbacks.
  const { records: after } = await world.centerActor.changes(0);
  const visible = Object.entries(after)
    .filter(([key]) => key.startsWith("callback:"))
    .map(([, value]) => value)
    .filter((cb) => cb && cb.status === "pending");
  assert.equal(visible.length, 3, `pending callbacks stay visible: ${Object.keys(after)}`);
});

// Step 2: a deadline exists only when the code that acts on it runs under the
// current switches. Busy lines off leaves pending callbacks visible but gives
// them no deadline; turning busy lines on orders them as designed.
test("loop-1 step 2: callback deadlines follow the busy-lines switch", async (t) => {
  const { callDeadlines } = await import("../lib/center/tick.mjs");
  const start = 1_700_000_000_000;
  const past = start - 3_600_000;
  const records = seedRecords({ callbacks: ["c1"], at: past });
  const offered = {
    ...records["callback:c1"],
    id: "c2",
    offered_agent_id: "agt_maya",
    offer_expires_at: new Date(start - 1000).toISOString(),
    order_since: new Date(past).toISOString(),
    // Fresh array: the actor wire codec rejects a value shared with c1.
    skipped_agent_ids: [],
  };
  records["callback:c2"] = offered;

  const prevBusy = process.env.CC_BUSY_LINES;
  t.after(() => {
    if (prevBusy === undefined) delete process.env.CC_BUSY_LINES;
    else process.env.CC_BUSY_LINES = prevBusy;
  });

  process.env.CC_BUSY_LINES = "0";
  const offKinds = callDeadlines(records, start)
    .filter((d) => d.callbackId)
    .map((d) => d.kind);
  assert.deepEqual(offKinds, [], "busy lines off has no callback deadline");

  const offWorld = await createRealActors({
    start,
    switches: { CC_PERSON_LOGIN: "1", CC_TRANSFERS: "0", CC_BUSY_LINES: "0" },
  });
  try {
    await offWorld.centerActor.submit({
      type: "app.bootstrap",
      internal: true,
      records,
    });
    await offWorld.centerActor.runDue(start);
    const { records: offRecords } = await offWorld.centerActor.changes(0);
    const offRow = offRecords["callback:c1"];
    assert.equal(offRow?.status, "pending", "pending callback stays visible off");
    assert.equal(offRow.order_since, null);
  } finally {
    await offWorld.close();
  }

  process.env.CC_BUSY_LINES = "1";
  const onKinds = callDeadlines(records, start)
    .filter((d) => d.callbackId)
    .map((d) => d.kind)
    .sort();
  assert.deepEqual(onKinds, ["callback_due", "callback_offer_timeout"]);

  const onWorld = await createRealActors({
    start,
    switches: { CC_PERSON_LOGIN: "1", CC_TRANSFERS: "0", CC_BUSY_LINES: "1", CC_CALLBACKS: "1" },
  });
  try {
    await onWorld.centerActor.submit({
      type: "app.bootstrap",
      internal: true,
      records,
    });
    await onWorld.centerActor.runDue(start);
    const { records: onRecords } = await onWorld.centerActor.changes(0);
    const row = onRecords["callback:c1"];
    assert.ok(row.order_since, "turning busy lines on orders the pending callback");
  } finally {
    await onWorld.close();
  }
});
