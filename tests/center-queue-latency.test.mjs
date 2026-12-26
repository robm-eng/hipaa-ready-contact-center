import test from "node:test";
import assert from "node:assert/strict";
import { createCallEngine } from "../lib/call-engine.mjs";
import { captureEngineRecords } from "../lib/center/engine-turn.mjs";
import { createRealActors } from "./helpers/center-actor-harness.mjs";

const NOW = 1_700_000_000_000;
const PAGES = 12;
const SECOND = 1000;
const PROCESSOR_MS = 1;
const RELEASE = { CC_PERSON_LOGIN: "0", CC_TRANSFERS: "0", CC_BUSY_LINES: "0" };

function seedRecords() {
  const engine = createCallEngine({
    settings: { mode: "demo", autoRing: false, softphone: false },
  });
  const started = engine.enqueueInbound({
    caller_number: "+12125550100",
    destination_number: "+12028675300",
    queue_id: "q_intake",
  });
  const records = captureEngineRecords(engine);
  records.settings = {
    ...records.settings,
    mode: "demo",
    autoRing: false,
    softphone: false,
  };
  records.meta = { schema: 1, outboxSeq: 0, relay: {} };
  return { records, callId: started.call.id };
}

function changeEvent(second) {
  return {
    id: `evt-second-${second}`,
    type: "agent.status",
    agentId: "agt_luis",
    status: second % 2 === 0 ? "Available" : "Break",
    by: { personId: null },
    legacy_viewer: { role: "admin" },
  };
}

test("step 5: 12 pages reading changes every second leave Answer waiting under 20 ms with processor cost", async (t) => {
  const { records, callId } = seedRecords();
  const world = await createRealActors({
    start: NOW,
    switches: RELEASE,
    centerDelayMs: PROCESSOR_MS,
    centerRecords: records,
    centerVersion: 1,
    // Steady warm actor: the changes ring lives in actor memory, so an
    // eviction between every call would force a full copy each time.
    evictBetweenCalls: false,
  });
  t.after(() => world.close());

  const pages = Array.from({ length: PAGES }, () => ({
    since: 0,
    epoch: null,
    version: 0,
    changed: [],
  }));

  // Every open page starts from one full copy, then only reads changes.
  {
    const replies = pages.map((page) =>
      world.centerActor.changes(page.since, page.epoch),
    );
    await world.platform.runFor(PROCESSOR_MS * (PAGES + 2));
    const resolved = await Promise.all(replies);
    for (let i = 0; i < pages.length; i += 1) {
      const reply = resolved[i];
      assert.equal(reply.full, true, "first read is a full copy");
      assert.ok(reply.records[`call:${callId}`], "page copy holds the call");
      pages[i].since = reply.version;
      pages[i].epoch = reply.epoch;
      pages[i].version = reply.version;
    }
  }

  let pressStartedAt = null;
  const centerCore = world.centerActor.core;
  const originalPress = centerCore.press;
  centerCore.press = async (...args) => {
    pressStartedAt = world.platform.now;
    return originalPress.apply(centerCore, args);
  };

  const base = world.platform.now;
  let pressResult = null;
  let pressCalledAt = null;
  let pressPromise = null;

  // Three seconds: one saved change every second, every page polls once a
  // second, and the Answer press lands in the middle second behind the burst.
  for (let second = 0; second < 3; second += 1) {
    await world.platform.runUntil(base + second * SECOND);
    const change = world.centerActor.submit(changeEvent(second));
    const polls = pages.map((page) =>
      world.centerActor.changes(page.since, page.epoch),
    );
    if (second === 1) {
      pressCalledAt = world.platform.now;
      pressPromise = world.centerActor.press({
        viewer: { role: "admin", agentId: "agt_maya" },
        action: "call:own",
        agentId: "agt_maya",
        event: {
          id: "evt-answer-middle",
          type: "call.answerQueued",
          agentId: "agt_maya",
          callId,
        },
      });
    }
    await world.platform.runFor(PROCESSOR_MS * (PAGES + 4) + 4);
    const changeReply = await change;
    assert.equal(changeReply.result?.ok !== false, true, JSON.stringify(changeReply));
    const pollReplies = await Promise.all(polls);
    for (let i = 0; i < pages.length; i += 1) {
      const reply = pollReplies[i];
      assert.notEqual(reply.full, true, "later reads use changes only");
      assert.equal(reply.changed, true, "each page sees the new change");
      assert.equal(reply.version, changeReply.version);
      assert.equal(Object.hasOwn(reply.records, "agent:agt_luis"), true);
      assert.equal(Object.hasOwn(reply.records, "settings"), false);
      assert.ok(
        Object.keys(reply.records).length <= 10,
        `only changed records travel (${Object.keys(reply.records).join(", ")})`,
      );
      pages[i].since = reply.version;
      pages[i].version = reply.version;
      pages[i].changed.push(second);
    }
    if (second === 1) {
      pressResult = await pressPromise;
      const waited = pressStartedAt - pressCalledAt;
      assert.ok(waited >= 0, "press wait is measured");
      assert.ok(
        waited < 20,
        `Center waiting time before press was ${waited} ms with ${PAGES} pages and processor cost`,
      );
    }
  }

  assert.ok(pressResult && pressResult.ok === true, JSON.stringify(pressResult));
  const afterReply = world.centerActor.changes(0);
  await world.platform.runFor(PROCESSOR_MS + 2);
  const { records: after } = await afterReply;
  const call = after[`call:${callId}`];
  assert.ok(call, "answered call remains in live records");
  assert.notEqual(call.state, "queued", "Answer moved the call out of the queue");
  assert.equal(after["agent:agt_maya"].status, "Busy");
  for (const page of pages) {
    assert.deepEqual(page.changed, [0, 1, 2], "every page read every change");
  }
});
