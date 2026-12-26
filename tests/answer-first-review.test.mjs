// Review fixes for answer-first: poison presses drop after two tries or 60 s,
// long storage outages stay bounded like attack 3, pages keep the press result
// until a newer version arrives, and a refused re-decision never notifies a
// person whose save already worked.
import test from "node:test";
import assert from "node:assert/strict";
import { createRealActors } from "./helpers/center-actor-harness.mjs";
import { seedCallRecords } from "../lib/center/calls.mjs";
import { REFUSAL_MARKER } from "../lib/center/edge/refusal.mjs";
import {
  PENDING_PRESS_KEY,
  flushPendingPress,
  queuePendingPress,
} from "../lib/center/edge/pending-save.mjs";

const NOW = Date.now();
const ISO = (ms) => new Date(ms).toISOString();
const VIEWER = { id: "local", name: "Local operator", kind: "local", role: "admin", agentId: null };

function seedRecords() {
  return seedCallRecords({
    settings: { autoRing: true, softphone: true, mode: "demo" },
  });
}

async function setupWorld(t, { failing = false } = {}) {
  const previousRelay = process.env.CENTER_RELAY_URL;
  process.env.CENTER_RELAY_URL = "https://relay.example.test";
  t.after(() => {
    if (previousRelay === undefined) delete process.env.CENTER_RELAY_URL;
    else process.env.CENTER_RELAY_URL = previousRelay;
  });
  const world = await createRealActors({
    start: NOW,
    evictBetweenCalls: false,
    switches: {
      CC_PERSON_LOGIN: "0",
      CC_TRANSFERS: "0",
      CC_BUSY_LINES: "0",
    },
    extraEnv: { CENTER_RELAY_URL: "https://relay.example.test" },
  });
  t.after(() => world.close());
  await world.centerActor.submit({
    type: "app.bootstrap",
    internal: true,
    records: seedRecords(),
  });
  for (const agentId of ["agt_maya", "agt_luis"]) {
    await world.centerActor.submit({
      type: "call.setBrowserPresence",
      agentId,
      patch: { tab: "tab-1", ready: true, mic: "granted", epoch: "e1", seq: 1 },
      now: NOW,
    });
  }
  await world.centerActor.submit({
    type: "call.enqueueInbound",
    input: {
      caller_number: "+12125550100",
      destination_number: "+12028675300",
      queue_id: "q_intake",
    },
  });
  const records = (await world.centerActor.changes(0, null)).records;
  const callId = Object.keys(records).find((key) => key.startsWith("call:")).slice(5);
  if (failing) {
    const storage = world.centerCtx.storage;
    const original = storage.transaction.bind(storage);
    world.restoreStorage = () => {
      storage.transaction = original;
    };
    storage.transaction = async () => {
      throw new Error("storage down");
    };
  }
  return { world, callId };
}

function pressAnswer(world, callId, options = {}) {
  const {
    agentId = "agt_maya",
    pressId = null,
    viewer = VIEWER,
  } = options;
  const args = {
    action: "call:own",
    agentId,
    event: { type: "call.answerQueued", agentId, callId },
  };
  if (pressId) args.pressId = pressId;
  args.viewer = viewer;
  return world.centerActor.press(args);
}

function savedRecords(world) {
  return world.centerActor.changes(0, null).then((reply) => reply.records);
}

function fakeStorage() {
  const map = new Map();
  return {
    map,
    async get(key) {
      return map.has(key) ? map.get(key) : undefined;
    },
    async put(key, value) {
      map.set(key, value);
    },
    async delete(key) {
      map.delete(key);
    },
  };
}

const payload = (id) => ({
  pressId: id,
  event: { id, type: "call.answerQueued", agentId: "agt_maya", callId: "call_1" },
});

// ---------------------------------------------------------------------------
// Review point 1: a poison press must not hold the Sender forever.
// ---------------------------------------------------------------------------

test("review 1: a non-storage savePress failure drops the press after two tries, notices the person and logs safely", async () => {
  const storage = fakeStorage();
  await queuePendingPress(storage, payload("press-poison"), 1000);
  const logs = [];
  const notices = [];
  let tries = 0;
  const savePress = async () => {
    tries += 1;
    return { ok: false, saved: false, status: 400, code: "BAD_PAYLOAD" };
  };
  const first = await flushPendingPress({
    storage,
    savePress,
    notify: (item) => notices.push(item),
    log: (line) => logs.push(line),
    now: 1000,
  });
  assert.equal(tries, 1);
  assert.equal(first.pending, true);
  assert.ok(await storage.get(PENDING_PRESS_KEY), "kept for the second try");
  const second = await flushPendingPress({
    storage,
    savePress,
    notify: (item) => notices.push(item),
    log: (line) => logs.push(line),
    now: 2000,
  });
  assert.equal(tries, 2);
  assert.equal(second.pending, false, "dropped after two tries");
  assert.equal(second.dropped, true);
  assert.equal(await storage.get(PENDING_PRESS_KEY), undefined, "kept press removed");
  assert.equal(notices.length, 1, "person is told the Answer was not saved");
  assert.equal(notices[0]?.event?.agentId ?? notices[0]?.agentId, "agt_maya");
  assert.equal(logs.length, 1, "one safe log line");
  assert.match(String(logs[0]), /pending_press_dropped/);
  assert.equal(String(logs[0]).includes("agt_maya"), false, "no person data in log");
  assert.equal(String(logs[0]).includes("call_1"), false, "no call data in log");
  assert.equal(String(logs[0]).includes("press-poison"), false, "no press id in log");
});

test("review 1: thrown code error and reply without ok drop after two tries; storage unavailable keeps retrying", async () => {
  {
    const storage = fakeStorage();
    await queuePendingPress(storage, payload("press-throw"), 1000);
    const notices = [];
    let tries = 0;
    const savePress = async () => {
      tries += 1;
      throw Object.assign(new Error("bad press payload"), { code: "BAD_PAYLOAD", status: 400 });
    };
    const first = await flushPendingPress({
      storage,
      savePress,
      notify: (item) => notices.push(item),
      log: () => {},
      now: 1000,
    });
    assert.equal(first.pending, true, "first failure waits one step");
    const second = await flushPendingPress({
      storage,
      savePress,
      notify: (item) => notices.push(item),
      log: () => {},
      now: 2000,
    });
    assert.equal(tries, 2);
    assert.equal(second.pending, false);
    assert.equal(second.dropped, true);
    assert.equal(notices.length, 1);
  }
  {
    const storage = fakeStorage();
    await queuePendingPress(storage, payload("press-no-ok"), 1000);
    let tries = 0;
    const savePress = async () => {
      tries += 1;
      return { saved: false };
    };
    await flushPendingPress({ storage, savePress, log: () => {}, now: 1000 });
    const second = await flushPendingPress({ storage, savePress, log: () => {}, now: 2000 });
    assert.equal(tries, 2);
    assert.equal(second.pending, false);
    assert.equal(second.dropped, true);
  }
  {
    const storage = fakeStorage();
    await queuePendingPress(storage, payload("press-storage"), 1000);
    const notices = [];
    let tries = 0;
    const savePress = async () => {
      tries += 1;
      return { ok: false, saved: false, retry: true };
    };
    for (const now of [1000, 2000, 4000, 8000]) {
      const reply = await flushPendingPress({
        storage,
        savePress,
        notify: (item) => notices.push(item),
        log: () => {},
        now,
      });
      assert.equal(reply.pending, true, "storage outage keeps the press");
      assert.equal(reply.dropped, undefined);
    }
    assert.equal(tries, 4, "one try per backoff step");
    assert.equal(notices.length, 0, "storage outage never sends a notice");
  }
});

test("review 1: a kept press older than 60 s is dropped with the same notice and safe log", async () => {
  const storage = fakeStorage();
  await queuePendingPress(storage, payload("press-old"), 1000);
  const notices = [];
  const logs = [];
  let tries = 0;
  const savePress = async () => {
    tries += 1;
    return { ok: false, saved: false, retry: true };
  };
  await flushPendingPress({
    storage,
    savePress,
    notify: (item) => notices.push(item),
    log: (line) => logs.push(line),
    now: 1000,
  });
  const early = await flushPendingPress({
    storage,
    savePress,
    notify: (item) => notices.push(item),
    log: (line) => logs.push(line),
    now: 1500,
  });
  assert.equal(tries, 1, "no attempt before the backoff step");
  assert.equal(early.pending, true);
  const aged = await flushPendingPress({
    storage,
    savePress,
    notify: (item) => notices.push(item),
    log: (line) => logs.push(line),
    now: 61001,
  });
  assert.equal(tries, 1, "aged press dropped without another Center try");
  assert.equal(aged.pending, false);
  assert.equal(aged.dropped, true);
  assert.equal(await storage.get(PENDING_PRESS_KEY), undefined);
  assert.equal(notices.length, 1);
  assert.match(String(logs[0]), /pending_press_dropped/);
  assert.equal(String(logs[0]).includes("agt_maya"), false);
});

test("review 1: Sender drops a poison press after two tries, writes the notice and resumes commands", async (t) => {
  const { world, callId } = await setupWorld(t);
  const answer = await pressAnswer(world, callId, { pressId: "press-sender-poison" });
  assert.equal(answer.unsaved, true);
  world.restartActor("center");
  await world.platform.runFor(1);
  await world.centerActor.changes(0, null);
  const core = world.centerActor.core;
  let attempts = 0;
  core.savePress = async () => {
    attempts += 1;
    return { ok: false, saved: false, status: 400, code: "BAD_PAYLOAD" };
  };
  const beforeDue = world.centerCalls.filter((name) => name === "due").length;
  await world.senderActor.queueSavePress(answer.press);
  await world.platform.runFor(50);
  assert.equal(attempts, 1, "first try happened");
  assert.ok(await world.senderCtx.storage.get(PENDING_PRESS_KEY), "press kept for one retry");
  await world.platform.runFor(1150);
  assert.equal(attempts, 2, "second try then dropped");
  assert.equal(await world.senderCtx.storage.get(PENDING_PRESS_KEY), undefined);
  const saved = await savedRecords(world);
  assert.equal(
    saved["agent:agt_maya"].softphone_notice?.code,
    "answer_not_saved",
    "person gets the correction notice",
  );
  const droppedWatch = world.warnings.filter((args) =>
    args.some((part) => String(part).includes("pending_press_dropped")),
  );
  assert.equal(droppedWatch.length, 1, "one safe log line");
  const line = droppedWatch[0].map(String).join(" ");
  assert.equal(line.includes("agt_maya"), false);
  assert.equal(line.includes(callId), false);
  assert.equal(line.includes("press-sender-poison"), false);
  assert.ok(
    world.centerCalls.filter((name) => name === "due").length > beforeDue,
    "Sender resumed commands after dropping the poison press",
  );
});

// ---------------------------------------------------------------------------
// Review point 2: long storage outage stays bounded like attack 3.
// ---------------------------------------------------------------------------

test("review 2: ten minutes of failing storage after Answer stays bounded and tries once per backoff step", async (t) => {
  const { world, callId } = await setupWorld(t, { failing: true });
  const storage = world.centerCtx.storage;
  const attempts = [];
  const failingTransaction = storage.transaction;
  storage.transaction = async (...args) => {
    attempts.push(world.platform.now);
    return failingTransaction(...args);
  };
  world.resetStats();
  const start = world.platform.now;
  const answer = await pressAnswer(world, callId, { pressId: "press-outage" });
  assert.equal(answer.unsaved, true);
  await world.senderActor.queueSavePress(answer.press);
  const tenMinutes = 10 * 60 * 1000;
  await world.platform.runFor(tenMinutes, { maxEvents: 5_000_000 });
  const end = start + tenMinutes;
  const minutes = [];
  for (let m = 0; m < 10; m += 1) {
    const from = start + m * 60_000;
    const to = from + 60_000;
    const alarms = world.platform.alarmDeliveries.filter((a) => a.now >= from && a.now < to);
    const turns = world.turnLog.filter((row) => row.at >= from && row.at < to);
    const tells = world.tellLog.filter((row) => row.at >= from && row.at < to);
    const kicks = world.kickLog.filter((row) => row.at >= from && row.at < to);
    minutes.push({
      centerAlarms: alarms.filter((a) => a.actor === "center").length,
      senderAlarms: alarms.filter((a) => a.actor === "sender").length,
      alarms: alarms.length,
      centerTurns: turns.filter((row) => row.actor === "center").length,
      senderTurns: turns.filter((row) => row.actor === "sender").length,
      turns: turns.length,
      tells: tells.length,
      kicks: kicks.length,
    });
  }
  const peaks = {};
  for (const row of minutes) {
    for (const [key, value] of Object.entries(row)) {
      peaks[key] = Math.max(peaks[key] ?? 0, value);
    }
  }
  const totalTurns = minutes.reduce((sum, row) => sum + row.turns, 0);
  const bounds = {
    alarms: 40,
    centerAlarms: 20,
    senderAlarms: 20,
    centerTurns: 120,
    senderTurns: 40,
    turns: 150,
    tells: 16,
    kicks: 8,
  };
  for (const [key, max] of Object.entries(bounds)) {
    assert.ok(
      peaks[key] <= max,
      `minute peak ${key} ${peaks[key]} exceeds attack 3 bound ${max}`,
    );
  }
  assert.ok(totalTurns <= 3000, `total turns ${totalTurns} exceeds attack 3 bound 3000`);
  assert.ok(attempts.length > 0, "storage was exercised");
  assert.ok(attempts.length <= 60, `too many storage tries over ten minutes: ${attempts.length}`);
  const storedPending = await world.senderCtx.storage.get(PENDING_PRESS_KEY);
  assert.equal(storedPending, undefined, "kept press dropped by the 60 s age limit");
  const saved = await savedRecords(world);
  assert.equal(saved[`call:${callId}`].state, "agent_ringing", "still unsaved after outage");
  world.restoreStorage();
  // Storage is back: a fresh Answer press saves normally (browser heartbeat
  // and offer freshness are restored too, since ten minutes passed).
  await world.centerActor.submit({
    type: "call.setBrowserPresence",
    agentId: "agt_maya",
    patch: { tab: "tab-1", ready: true, mic: "granted", epoch: "e1", seq: 2 },
    now: world.platform.now,
  });
  const again = await pressAnswer(world, callId, { pressId: "press-after-outage" });
  assert.equal(again.ok, true, JSON.stringify(again));
  assert.equal(again.unsaved, true);
  const savedAgain = await world.centerActor.savePress(again.press);
  assert.equal(savedAgain.saved, true, JSON.stringify(savedAgain));
  const after = await savedRecords(world);
  assert.equal(after[`call:${callId}`].agent_id, "agt_maya");
  assert.equal(after[`call:${callId}`].state, "agent_answered");
});

// ---------------------------------------------------------------------------
// Review point 3: the page keeps the press result until a newer version.
// ---------------------------------------------------------------------------

test("review 3: /changes and /api/state read saved records only; page keeps Connected until a newer version", async (t) => {
  const { openApp, closeApp } = await import("../lib/center/app.mjs");
  const { MemoryStore } = await import("../lib/center/store.mjs");
  const { answerQuestion } = await import("../lib/center/questions.mjs");
  const { press } = await import("../lib/center/press.mjs");
  const { applyDeskState } = await import("../lib/ui-state.mjs");
  const savedRelay = process.env.CENTER_RELAY_URL;
  const savedLogin = process.env.CC_PERSON_LOGIN;
  const savedSessionSecret = process.env.CC_SESSION_SECRET;
  process.env.CENTER_RELAY_URL = "https://relay.example.test";
  delete process.env.CC_PERSON_LOGIN;
  delete process.env.CC_SESSION_SECRET;
  t.after(() => {
    if (savedRelay === undefined) delete process.env.CENTER_RELAY_URL;
    else process.env.CENTER_RELAY_URL = savedRelay;
    if (savedLogin === undefined) delete process.env.CC_PERSON_LOGIN;
    else process.env.CC_PERSON_LOGIN = savedLogin;
    if (savedSessionSecret === undefined) delete process.env.CC_SESSION_SECRET;
    else process.env.CC_SESSION_SECRET = savedSessionSecret;
  });
  const app = await openApp({
    store: new MemoryStore({ records: seedRecords(), version: 1 }),
    clock: () => NOW,
    start: false,
  });
  t.after(() => closeApp());
  await app.submit({
    type: "call.setBrowserPresence",
    agentId: "agt_maya",
    patch: { tab: "tab-1", ready: true, mic: "granted", epoch: "e1", seq: 1 },
    now: NOW,
  });
  await app.submit({
    type: "call.enqueueInbound",
    internal: true,
    input: {
      caller_number: "+12125550100",
      destination_number: "+12028675300",
      queue_id: "q_intake",
    },
  });
  const records = (await app.center.changes(0, null)).records;
  const callId = Object.keys(records).find((key) => key.startsWith("call:")).slice(5);
  const versionBefore = app.center.version;
  const ctx = {
    center: app.center,
    historyStore: app.historyStore,
    answerQuestion,
    clock: () => NOW,
  };
  const pressed = await press(ctx, {
    viewer: VIEWER,
    agentId: "agt_maya",
    event: { type: "call.answerQueued", agentId: "agt_maya", callId },
  });
  assert.equal(pressed.ok, true, JSON.stringify(pressed));
  assert.equal(pressed.unsaved, true);
  assert.equal(pressed.state?.version, versionBefore, "press page result keeps the saved version");
  assert.equal(
    pressed.state?.snapshot?.calls?.find((call) => call.id === callId)?.state,
    "agent_answered",
    "press reply shows the Answer that was decided in memory",
  );
  const poll = await answerQuestion(ctx, "state", { viewer: VIEWER });
  assert.equal(poll.version, versionBefore);
  assert.equal(
    poll.snapshot.calls.find((call) => call.id === callId).state,
    "agent_ringing",
    "/api/state reads saved records only",
  );
  const changes = app.center.changes(0, null);
  assert.equal(changes.version, versionBefore);
  assert.equal(
    changes.records[`call:${callId}`].state,
    "agent_ringing",
    "/changes reads saved records only",
  );
  const page = applyDeskState(poll, pressed.state);
  assert.equal(
    page.snapshot.calls.find((call) => call.id === callId).state,
    "agent_answered",
    "press reply puts Connected on the page",
  );
  const afterPoll = applyDeskState(page, poll);
  assert.equal(
    afterPoll.snapshot.calls.find((call) => call.id === callId).state,
    "agent_answered",
    "equal-version full poll does not jump the page back to ringing",
  );
  const afterUnchanged = applyDeskState(afterPoll, {
    version: versionBefore,
    unchanged: true,
    viewer: poll.viewer,
  });
  assert.equal(
    afterUnchanged.snapshot.calls.find((call) => call.id === callId).state,
    "agent_answered",
    "unchanged notice keeps the press result",
  );
  // Saving the held press makes a newer version; the page accepts saved state.
  const saved = await app.center.savePress(pressed.press);
  assert.equal(saved.saved, true, JSON.stringify(saved));
  const newer = await answerQuestion(ctx, "state", { viewer: VIEWER });
  assert.equal(
    newer.snapshot.calls.find((call) => call.id === callId).state,
    "agent_answered",
    "saved state has the Answer",
  );
  assert.ok(newer.version > versionBefore, "saved state has a newer version");
  const afterSave = applyDeskState(afterUnchanged, newer);
  assert.equal(afterSave.version, newer.version);
  assert.equal(
    afterSave.snapshot.calls.find((call) => call.id === callId).state,
    "agent_answered",
  );
});

test("review 3: a second person's screen reading saved state cannot press Answer and win during the gap", async (t) => {
  const { world, callId } = await setupWorld(t);
  const first = await pressAnswer(world, callId, { agentId: "agt_maya", pressId: "press-maya-gap" });
  assert.equal(first.ok, true, JSON.stringify(first));
  assert.equal(first.unsaved, true);
  const versionBefore = first.sync?.version ?? (await world.centerActor.changes(0, null)).version;
  const saved = await savedRecords(world);
  assert.equal(saved[`call:${callId}`].state, "agent_ringing", "saved records still ring");
  const secondScreen = await world.centerActor.changes(0, null);
  assert.equal(secondScreen.version, versionBefore);
  assert.equal(
    secondScreen.records[`call:${callId}`].state,
    "agent_ringing",
    "second screen sees saved ringing state",
  );
  const second = await pressAnswer(world, callId, { agentId: "agt_luis", pressId: "press-luis-gap" });
  assert.equal(second.ok, false, "second person cannot win");
  assert.equal(second.status, 409);
  assert.equal(second[REFUSAL_MARKER], undefined);
  const stillSaved = await savedRecords(world);
  assert.equal(stillSaved[`call:${callId}`].state, "agent_ringing");
  assert.equal(await world.centerActor.changes(0, null).then((r) => r.version), versionBefore);
  const savedFirst = await world.centerActor.savePress(first.press);
  assert.equal(savedFirst.saved, true, JSON.stringify(savedFirst));
  const after = await savedRecords(world);
  assert.equal(after[`call:${callId}`].agent_id, "agt_maya");
  assert.equal(after[`call:${callId}`].state, "agent_answered");
});

// ---------------------------------------------------------------------------
// Review point 4: refused re-decision never notifies a save that already worked.
// ---------------------------------------------------------------------------

test("review 4: savePress retry after the first save worked (dedupe present, expired, pruned) gives ok with no notice", async (t) => {
  const { world, callId } = await setupWorld(t);
  const answer = await pressAnswer(world, callId, { pressId: "press-dedupe-ok" });
  assert.equal(answer.unsaved, true);
  const first = await world.centerActor.savePress(answer.press);
  assert.equal(first.saved, true, JSON.stringify(first));
  const savedAfterFirst = await savedRecords(world);
  assert.equal(savedAfterFirst[`call:${callId}`].agent_id, "agt_maya");
  assert.equal(savedAfterFirst[`call:${callId}`].state, "agent_answered");
  const versionAfterFirst = await world.centerActor.changes(0, null).then((r) => r.version);

  const duplicate = await world.centerActor.savePress(answer.press);
  assert.equal(duplicate.ok, true, JSON.stringify(duplicate));
  assert.notEqual(duplicate.refused, true);
  assert.notEqual(duplicate.notice, true);
  let saved = await savedRecords(world);
  assert.equal(saved["agent:agt_maya"].softphone_notice ?? null, null, "no notice on duplicate retry");
  assert.equal(await world.centerActor.changes(0, null).then((r) => r.version), versionAfterFirst);

  // Expire the dedupe row and prune it with another writing turn.
  world.platform.advance(31 * 60 * 1000);
  await world.centerActor.submit({
    type: "call.setBrowserPresence",
    agentId: "agt_maya",
    patch: { tab: "tab-2", ready: true, mic: "granted", epoch: "e1", seq: 2 },
    now: world.platform.now,
  });
  saved = await savedRecords(world);
  assert.equal(saved[`dedupe:press-dedupe-ok`], undefined, "dedupe row pruned/expired");
  const afterExpiry = await world.centerActor.savePress(answer.press);
  assert.equal(afterExpiry.ok, true, JSON.stringify(afterExpiry));
  assert.notEqual(afterExpiry.refused, true);
  assert.notEqual(afterExpiry.notice, true);
  saved = await savedRecords(world);
  assert.equal(saved["agent:agt_maya"].softphone_notice ?? null, null, "no notice after dedupe pruned");
});

test("review 4: an event without an id re-saved or retried after it worked gives ok with no notice", async (t) => {
  const { world, callId } = await setupWorld(t);
  const answer = await pressAnswer(world, callId, { pressId: "press-no-event-id" });
  assert.equal(answer.unsaved, true);
  world.restartActor("center");
  await world.platform.runFor(1);
  const item = JSON.parse(JSON.stringify(answer.press));
  if (item.event) delete item.event.id;
  const first = await world.centerActor.savePress(item);
  assert.equal(first.saved, true, JSON.stringify(first));
  const versionAfterFirst = await world.centerActor.changes(0, null).then((r) => r.version);
  const saved = await savedRecords(world);
  assert.equal(saved[`call:${callId}`].agent_id, "agt_maya");
  assert.equal(saved[`call:${callId}`].state, "agent_answered");
  const second = await world.centerActor.savePress(item);
  assert.equal(second.ok, true, JSON.stringify(second));
  assert.notEqual(second.refused, true);
  assert.notEqual(second.notice, true);
  const after = await savedRecords(world);
  assert.equal(after["agent:agt_maya"].softphone_notice ?? null, null, "no notice for same person");
  assert.equal(await world.centerActor.changes(0, null).then((r) => r.version), versionAfterFirst);
});

// Keep ISO helper referenced so lint-free if unused in future edits.
assert.equal(ISO(NOW).startsWith("20"), true);
