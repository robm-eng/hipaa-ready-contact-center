import test from "node:test";
import assert from "node:assert/strict";
import { createRealActors } from "./helpers/center-actor-harness.mjs";
import { seedCallRecords } from "../lib/center/calls.mjs";
import { createUserSessionToken } from "../lib/operator-gate.mjs";
import { REFUSAL_MARKER } from "../lib/center/edge/refusal.mjs";

const NOW = Date.now();
const ISO = (ms) => new Date(ms).toISOString();
const VIEWER = { id: "local", name: "Local operator", kind: "local", role: "admin", agentId: null };

function seedWithLogin() {
  const records = seedCallRecords({
    settings: { autoRing: true, softphone: true, mode: "demo" },
  });
  records["person:person_press"] = {
    id: "person_press",
    username: "press.admin",
    display_name: "Press Admin",
    role: "admin",
    staff_id: "agt_maya",
    active: true,
    password_hash: "hash",
    password_salt: "salt",
    must_change_password: false,
    auth_source: "password",
    version: 1,
    created_at: ISO(NOW - 1000),
    updated_at: ISO(NOW - 1000),
  };
  records["session:sess_press"] = {
    id: "sess_press",
    user_id: "person_press",
    created_at: ISO(NOW - 1000),
    expires_at: ISO(NOW + 12 * 60 * 60 * 1000),
    idle_at: ISO(NOW - 1000),
    revoked_at: null,
  };
  return records;
}

async function setupWorld(t, { personLogin = "0", failing = false } = {}) {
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
      CC_PERSON_LOGIN: personLogin,
      CC_TRANSFERS: "0",
      CC_BUSY_LINES: "0",
    },
    extraEnv: { CENTER_RELAY_URL: "https://relay.example.test" },
  });
  t.after(() => world.close());
  await world.centerActor.submit({
    type: "app.bootstrap",
    internal: true,
    records: seedWithLogin(),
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
    personLogin = "0",
    pressId = null,
    viewer = VIEWER,
    sync = null,
  } = options;
  const args = {
    action: "call:own",
    agentId,
    event: { type: "call.answerQueued", agentId, callId },
  };
  if (pressId) args.pressId = pressId;
  if (sync) args.sync = sync;
  if (personLogin === "1") {
    args.sessionId = "sess_press";
  } else {
    args.viewer = viewer;
  }
  return world.centerActor.press(args);
}

function savedRecords(world) {
  return world.centerActor.changes(0, null).then((reply) => reply.records);
}

function savedVersion(world) {
  return world.centerActor.changes(0, null).then((reply) => reply.version);
}

test("answer-first: browser Answer decides in memory with zero writes and saves later", async (t) => {
  const { world, callId } = await setupWorld(t);
  const before = await savedRecords(world);
  const versionBefore = await savedVersion(world);
  const answer = await pressAnswer(world, callId, {
    pressId: "press-one",
    sync: { since: 0, epoch: null },
  });
  assert.equal(answer.ok, true, JSON.stringify(answer));
  assert.equal(answer.unsaved, true);
  assert.equal(answer.pressId, "press-one");
  assert.equal(answer.timing.writes, 0, "Answer writes nothing");
  assert.equal(answer.timing.storageCalls >= 0, true);
  assert.equal(await savedVersion(world), versionBefore, "saved version unchanged");
  assert.ok(answer.sync, "sync page copy present");
  assert.equal(answer.sync.version, versionBefore, "sync never leaks the unsaved version");
  assert.equal(answer.sync.records[`call:${callId}`].state, "agent_ringing");
  assert.ok(answer.changed && typeof answer.changed === "object", "held reply carries changed records");
  assert.equal(answer.changed[`call:${callId}`]?.state, "agent_answered");
  assert.ok(
    Object.keys(answer.changed).length < Object.keys(before).length / 2,
    "held reply carries only keys this press changed",
  );
  assert.equal(Object.hasOwn(answer.changed, "settings"), false, "unchanged settings left out");
  const saved = await savedRecords(world);
  assert.deepEqual(saved[`call:${callId}`], before[`call:${callId}`], "saved call unchanged");
  const memory = world.centerActor.core.read();
  assert.equal(memory[`call:${callId}`].agent_id, "agt_maya");
  assert.equal(memory[`call:${callId}`].state, "agent_answered");
  assert.equal(memory["agent:agt_maya"].status, "Busy");
  assert.ok(Array.isArray(answer.sound) && answer.sound.length >= 1, "room told");

  const savePayload = answer.press ?? { pressId: answer.pressId, event: { type: "call.answerQueued", agentId: "agt_maya", callId } };
  const savedReply = await world.centerActor.savePress(savePayload);
  assert.equal(savedReply.saved, true, JSON.stringify(savedReply));
  const after = await savedRecords(world);
  assert.equal(after[`call:${callId}`].agent_id, "agt_maya");
  assert.equal(after[`call:${callId}`].state, "agent_answered");
  assert.equal(await savedVersion(world), versionBefore + 1, "one saved turn");
});

test("answer-first: person sign-in decides in memory and writes zero for Answer", async (t) => {
  process.env.CC_SESSION_SECRET = "answer-first-session-secret-0123456789";
  const { world, callId } = await setupWorld(t, { personLogin: "0" });
  const previous = process.env.CC_PERSON_LOGIN;
  process.env.CC_PERSON_LOGIN = "1";
  try {
    const answer = await pressAnswer(world, callId, { personLogin: "1", pressId: "press-signed" });
    assert.equal(answer.ok, true, JSON.stringify(answer));
    assert.equal(answer.unsaved, true);
    assert.equal(answer.timing.writes, 0);
    const saved = await savedRecords(world);
    assert.equal(saved[`call:${callId}`].state, "agent_ringing", "still unsaved");
    const savedReply = await world.centerActor.savePress(answer.press);
    assert.equal(savedReply.saved, true, JSON.stringify(savedReply));
    const after = await savedRecords(world);
    assert.equal(after[`call:${callId}`].agent_id, "agt_maya");
    assert.equal(after[`call:${callId}`].state, "agent_answered");
  } finally {
    if (previous === undefined) delete process.env.CC_PERSON_LOGIN;
    else process.env.CC_PERSON_LOGIN = previous;
    delete process.env.CC_SESSION_SECRET;
  }
  // token helper import is exercised by press route tests too
  assert.equal(typeof createUserSessionToken, "function");
});

test("answer-first: two presses within 5 ms refuse the second from memory before any save", async (t) => {
  const { world, callId } = await setupWorld(t);
  const versionBefore = world.centerActor.core.version;
  const [first, second] = await Promise.all([
    pressAnswer(world, callId, { agentId: "agt_maya", pressId: "press-race-maya" }),
    pressAnswer(world, callId, { agentId: "agt_luis", pressId: "press-race-luis" }),
  ]);
  const winner = first.ok ? first : second;
  const loser = first.ok ? second : first;
  assert.equal(winner.ok, true, JSON.stringify([first, second]));
  assert.equal(winner.unsaved, true);
  assert.equal(loser.ok, false, "second person refused");
  assert.equal(loser.status, 409);
  assert.equal(world.centerActor.core.version, versionBefore, "no write yet");
  const saved = await savedRecords(world);
  assert.equal(saved[`call:${callId}`].state, "agent_ringing", "still offered in saved records");
  const winnerId = winner.agentId;
  const loserId = winnerId === "agt_maya" ? "agt_luis" : "agt_maya";
  assert.equal(winnerId, "agt_maya", "must be the offered person");
  const memory = world.centerActor.core.read();
  assert.equal(memory[`call:${callId}`].agent_id, winnerId);
  assert.equal(memory[`call:${callId}`].state, "agent_answered");
  assert.equal(memory[`agent:${winnerId}`].status, "Busy");
  assert.equal(memory[`agent:${loserId}`].status, "Available");
  const saveReply = await world.centerActor.savePress(winner.press);
  assert.equal(saveReply.saved, true);
  const after = await savedRecords(world);
  assert.equal(after[`call:${callId}`].agent_id, winnerId);
  assert.equal(after[`call:${callId}`].state, "agent_answered");
  assert.equal(after[`agent:${winnerId}`].status, "Busy");
  assert.equal(after[`agent:${loserId}`].status, "Available");
});

test("answer-first: save failure retries, next writing turn saves unsaved first, no call command sent unsaved", async (t) => {
  const { world, callId } = await setupWorld(t, { failing: true });
  const answer = await pressAnswer(world, callId, { pressId: "press-fail" });
  assert.equal(answer.ok, true, JSON.stringify(answer));
  assert.equal(answer.unsaved, true);
  assert.equal(answer.timing.writes, 0);
  const versionBefore = await savedVersion(world);
  const commandsBefore = Object.keys(await savedRecords(world)).filter((key) => key.startsWith("cmd:"));
  const firstTry = await world.centerActor.savePress(answer.press);
  assert.equal(firstTry.retry, true);
  assert.equal(firstTry.saved, false);
  assert.equal(await savedVersion(world), versionBefore);
  // While unsaved, no saved command/outbox row exists and the saved call is untouched.
  const unsavedSaved = await savedRecords(world);
  assert.equal(unsavedSaved[`call:${callId}`].state, "agent_ringing");
  const commands = Object.keys(unsavedSaved).filter((key) => key.startsWith("cmd:"));
  assert.deepEqual(commands, commandsBefore, "no command saved while Answer is unsaved");
  // A later writing turn fails behind it and changes nothing.
  const later = await world.centerActor.submit({
    type: "call.setBrowserPresence",
    agentId: "agt_maya",
    patch: { tab: "tab-2", ready: true, mic: "granted", epoch: "e1", seq: 2 },
    now: NOW,
  });
  assert.equal(later?.[REFUSAL_MARKER], true, "later write does not pass the unsaved Answer");
  assert.equal(later.status, 503);
  // No call-ending command is sent while the Answer is unsaved.
  const hangupBlocked = await world.centerActor.submit({ type: "call.hangup", callId });
  assert.equal(hangupBlocked?.[REFUSAL_MARKER], true, "hang up does not pass the unsaved Answer");
  const still = await savedRecords(world);
  assert.equal(still[`call:${callId}`].state, "agent_ringing");
  assert.equal(still["presence:agt_maya"]?.tab ?? "tab-1", "tab-1");
  // Storage comes back: the next writing turn saves the Answer first in order.
  world.restoreStorage();
  const retry = await world.centerActor.savePress(answer.press);
  assert.equal(retry.saved, true, JSON.stringify(retry));
  const after = await savedRecords(world);
  assert.equal(after[`call:${callId}`].agent_id, "agt_maya");
  assert.equal(after[`call:${callId}`].state, "agent_answered");
  assert.equal(await savedVersion(world), versionBefore + 1);
});

test("answer-first: Center restart before save re-decides same person wins or refusal with notice", async (t) => {
  {
    const { world, callId } = await setupWorld(t);
    const answer = await pressAnswer(world, callId, { pressId: "press-restart-ok" });
    assert.equal(answer.unsaved, true);
    world.restartActor("center");
    await world.platform.runFor(1);
    const reply = await world.centerActor.savePress(answer.press);
    assert.equal(reply.saved, true, JSON.stringify(reply));
    const saved = await savedRecords(world);
    assert.equal(saved[`call:${callId}`].agent_id, "agt_maya");
    assert.equal(saved[`call:${callId}`].state, "agent_answered");
  }
  {
    const { world, callId } = await setupWorld(t);
    const answer = await pressAnswer(world, callId, { pressId: "press-restart-late" });
    assert.equal(answer.unsaved, true);
    world.restartActor("center");
    await world.platform.runFor(1);
    await world.centerActor.submit({ type: "call.hangup", callId });
    // The caller goes back in the queue and another person answers first.
    const other = await pressAnswer(world, callId, {
      agentId: "agt_luis",
      pressId: "press-restart-other",
    });
    assert.equal(other.ok, true, JSON.stringify(other));
    const reply = await world.centerActor.savePress(answer.press);
    assert.equal(reply.refused, true, JSON.stringify(reply));
    assert.equal(reply.notice, true);
    const saved = await savedRecords(world);
    assert.equal(saved[`call:${callId}`].agent_id, "agt_luis");
    assert.notEqual(saved[`call:${callId}`].agent_id, "agt_maya");
    assert.equal(
      saved["agent:agt_maya"].softphone_notice?.message,
      "This call was not saved as answered. Answer it again.",
    );
    const state = await world.centerActor.ask("state", { viewer: { role: "admin" } });
    assert.ok(state && typeof state === "object");
  }
});

test("answer-first: Sender keeps the whole press and retries savePress with backoff after restart", async (t) => {
  const { world, callId } = await setupWorld(t);
  const answer = await pressAnswer(world, callId, { pressId: "press-sender" });
  assert.equal(answer.unsaved, true);
  const versionBefore = await savedVersion(world);
  // Simulate Center eviction before its own save finished.
  world.restartActor("center");
  await world.senderActor.queueSavePress(answer.press);
  await world.platform.runFor(20);
  const saved = await savedRecords(world);
  assert.equal(saved[`call:${callId}`].agent_id, "agt_maya");
  assert.equal(saved[`call:${callId}`].state, "agent_answered");
  assert.ok((await savedVersion(world)) >= versionBefore + 1, "Sender saved the press");
});

test("answer-first: site Answer Server-Timing reports write-count 0 and the front saves at once", async (t) => {
  const { mkdtemp, rm } = await import("node:fs/promises");
  const os = await import("node:os");
  const path = await import("node:path");
  const { listenLocalCenter } = await import("../lib/center/edge/local.mjs");
  const { POST: callsPOST } = await import("../app/api/calls/route.js");
  const { closeApp, ensureApp } = await import("../lib/center/app.mjs");
  const saved = {
    personLogin: process.env.CC_PERSON_LOGIN,
    sessionSecret: process.env.CC_SESSION_SECRET,
    url: process.env.CENTER_URL,
    centerSecret: process.env.CENTER_SECRET,
    relay: process.env.CENTER_RELAY_URL,
    db: process.env.CC_LOCAL_DB_PATH,
  };
  process.env.CC_LOCAL_DB_PATH = ":memory:";
  delete process.env.CC_PERSON_LOGIN;
  delete process.env.CC_SESSION_SECRET;
  process.env.CENTER_RELAY_URL = "https://relay.example.test";
  const dir = await mkdtemp(path.join(os.tmpdir(), "cc-answer-first-"));
  const secret = "answer-first-center-secret";
  const local = await listenLocalCenter({
    file: path.join(dir, "center.json"),
    secret,
    clock: () => NOW,
  });
  try {
    await local.core.submit({
      type: "app.bootstrap",
      internal: true,
      records: seedCallRecords({ settings: { autoRing: true, softphone: true, mode: "demo" } }),
    });
    await local.core.submit({
      type: "call.setBrowserPresence",
      agentId: "agt_maya",
      patch: { tab: "tab-1", ready: true, mic: "granted", epoch: "e1", seq: 1 },
      now: NOW,
    });
    await local.core.submit({
      type: "call.enqueueInbound",
      input: {
        caller_number: "+12125550100",
        destination_number: "+12028675300",
        queue_id: "q_intake",
      },
    });
    const before = await local.core.changes(0);
    const stored = before.records;
    const beforeVersion = before.version;
    const callId = Object.keys(stored).find((key) => key.startsWith("call:")).slice(5);
    process.env.CENTER_URL = local.url;
    process.env.CENTER_SECRET = secret;
    await closeApp();
    await ensureApp();
    const response = await callsPOST(
      new Request("http://127.0.0.1:3100/api/calls", {
        method: "POST",
        headers: { host: "127.0.0.1:3100", "content-type": "application/json" },
        body: JSON.stringify({ action: "answer", callId, agentId: "agt_maya" }),
      }),
    );
    const text = await response.clone().text();
    assert.equal(response.status, 200, text);
    const body = JSON.parse(text);
    const pressedCall = body.snapshot?.calls?.find((call) => call.id === callId);
    assert.equal(
      pressedCall?.state,
      "agent_answered",
      "the hosting page reply shows the Answer decided in memory",
    );
    assert.equal(body.version, beforeVersion, "page copy keeps the saved version");
    assert.ok(body.heldPress?.pressId, "reply carries the held press marker");
    const header = response.headers.get("server-timing");
    assert.ok(header, "Server-Timing header present");
    const metrics = {};
    for (const part of header.split(",")) {
      const [name, dur] = part.trim().split(";dur=");
      metrics[name] = Number(dur);
    }
    assert.equal(metrics["write-count"], 0, "Answer writes nothing");
    assert.equal(metrics["storage-count"] >= 0, true);
    // The front starts Center.savePress right away without waiting for the reply.
    let after = null;
    for (let i = 0; i < 100; i += 1) {
      const storedNow = (await local.core.changes(0)).records;
      after = storedNow[`call:${callId}`];
      if (after?.state === "agent_answered") break;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.equal(after?.state, "agent_answered");
    assert.equal(after?.agent_id, "agt_maya");
    assert.ok((await local.core.changes(0)).version > beforeVersion, "saved after replying");
    await local.senderIdle?.();
  } finally {
    await closeApp();
    await local.stop();
    await rm(dir, { recursive: true, force: true });
    for (const [key, value] of [
      ["CC_PERSON_LOGIN", saved.personLogin],
      ["CC_SESSION_SECRET", saved.sessionSecret],
      ["CENTER_URL", saved.url],
      ["CENTER_SECRET", saved.centerSecret],
      ["CENTER_RELAY_URL", saved.relay],
      ["CC_LOCAL_DB_PATH", saved.db],
    ]) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});

test("answer-first: restart with failing storage stays a retry, then saves when storage returns", async (t) => {
  const { world, callId } = await setupWorld(t);
  const answer = await pressAnswer(world, callId, { pressId: "press-restart-retry" });
  assert.equal(answer.unsaved, true);
  world.restartActor("center");
  await world.platform.runFor(1);
  const storage = world.centerCtx.storage;
  const original = storage.transaction.bind(storage);
  storage.transaction = async () => {
    throw new Error("storage down");
  };
  try {
    const failed = await world.centerActor.savePress(answer.press);
    assert.equal(failed.retry, true, JSON.stringify(failed));
    assert.equal(failed.saved, false);
    assert.notEqual(failed.refused, true, "storage failure is not a refusal");
    const saved = await savedRecords(world);
    assert.equal(saved[`call:${callId}`].state, "agent_ringing", "still unsaved");
  } finally {
    storage.transaction = original;
  }
  const retried = await world.centerActor.savePress(answer.press);
  assert.equal(retried.saved, true, JSON.stringify(retried));
  const after = await savedRecords(world);
  assert.equal(after[`call:${callId}`].agent_id, "agt_maya");
  assert.equal(after[`call:${callId}`].state, "agent_answered");
});

test("answer-first: Center alarm saves an unsaved Answer after storage returns", async (t) => {
  const { world, callId } = await setupWorld(t, { failing: true });
  world.setMuted("sender", true);
  const answer = await pressAnswer(world, callId, { pressId: "press-alarm" });
  assert.equal(answer.unsaved, true);
  const failed = await world.centerActor.savePress(answer.press);
  assert.equal(failed.retry, true);
  world.restoreStorage();
  await world.platform.runFor(1500);
  const saved = await savedRecords(world);
  assert.equal(saved[`call:${callId}`].agent_id, "agt_maya");
  assert.equal(saved[`call:${callId}`].state, "agent_answered");
  assert.equal(world.centerActor.core.read()[`call:${callId}`].state, "agent_answered");
});

test("answer-first: Sender skips sending while the press is unsaved, then saves on its alarm and resumes", async (t) => {
  const { world, callId } = await setupWorld(t, { failing: true });
  world.setMuted("center", true);
  const answer = await pressAnswer(world, callId, { pressId: "press-sender-backoff" });
  assert.equal(answer.unsaved, true);
  const asksBefore = world.centerCalls.filter((name) => name === "ask").length;
  await world.senderActor.queueSavePress(answer.press);
  await world.platform.runFor(50);
  assert.equal(
    world.centerCalls.filter((name) => name === "ask").length,
    asksBefore,
    "Sender did not run a send turn while the press was unsaved",
  );
  world.restoreStorage();
  await world.platform.runFor(150);
  assert.equal(
    world.centerCalls.filter((name) => name === "ask").length,
    asksBefore,
    "Sender still waits for its backoff while the press is unsaved",
  );
  const still = await savedRecords(world);
  assert.equal(still[`call:${callId}`].state, "agent_ringing");
  await world.platform.runFor(1200);
  const after = await savedRecords(world);
  assert.equal(after[`call:${callId}`].agent_id, "agt_maya");
  assert.equal(after[`call:${callId}`].state, "agent_answered");
});
