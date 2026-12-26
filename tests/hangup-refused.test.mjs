import test from "node:test";
import assert from "node:assert/strict";
import { MemoryStore } from "../lib/center/store.mjs";
import { openCenter } from "../lib/center/center.mjs";
import {
  callPlans,
  hangupRecheckDelayMs,
  seedCallRecords,
} from "../lib/center/calls.mjs";
import { createSender } from "../lib/center/sender.mjs";
import { executeSavedCommand } from "../lib/center/execute.mjs";
import { dispatchTelnyxCommand } from "../lib/center/telnyx-commands.mjs";
import { MAX_ATTEMPTS, markResult } from "../lib/center/outbox.mjs";
import { tick } from "../lib/center/tick.mjs";
import { checkLegWatch, resetLegAskCache } from "../lib/center/watch.mjs";
import { liveCall } from "../lib/ui-state.mjs";
import { hangupNotice, possiblyOpenCalls } from "../components/workspace/model.mjs";
import {
  HANGUP_MAYBE_CONNECTED_MESSAGE,
  HANGUP_RETRYING_MESSAGE,
} from "../lib/refusal-messages.mjs";

const SEED = { settings: { autoRing: false, softphone: false, mode: "demo" } };
const CALLER = "+12125550100";
const CC = "cust-cc-1";

function quietLogger() {
  return { warn() {}, info() {}, error() {} };
}

async function openHangupCenter({ store, now = 1_700_000_000_000 } = {}) {
  const clock = { now };
  const memory = store ?? new MemoryStore({ records: seedCallRecords(SEED) });
  const center = await openCenter({
    store: memory,
    plans: callPlans(),
    clock: () => clock.now,
  });
  return {
    center,
    store: memory,
    clock,
    advance(ms) {
      clock.now += ms;
      return clock.now;
    },
  };
}

async function hangupQueuedCall(env) {
  await env.center.submit({
    type: "call.enqueueInbound",
    input: {
      caller_number: CALLER,
      call_control_id: CC,
      destination_number: "+12028675300",
      queue_id: "q_intake",
    },
  });
  const records = env.center.read();
  const callKey = Object.keys(records).find((key) => key.startsWith("call:"));
  assert.ok(callKey, "queued call exists");
  const callId = callKey.slice("call:".length);
  const hung = await env.center.submit({ type: "call.hangup", callId });
  return { callId, hung };
}

function senderFor(env, client, { onExecute } = {}) {
  return createSender({
    center: env.center,
    clock: () => env.clock.now,
    timeoutMs: 500,
    logger: quietLogger(),
    execute: async (row) => {
      if (onExecute) await onExecute(row);
      return executeSavedCommand(row, { client, settings: {}, liveReady: true });
    },
  });
}

function statusError(status, code) {
  return Object.assign(new Error(`Telnyx refused with ${status}`), {
    status,
    ...(code ? { code } : {}),
  });
}

function timeoutError() {
  return Object.assign(new Error("command timed out"), {
    code: "TELNYX_TIMEOUT",
    status: 504,
    timeout: true,
  });
}

test("hangup refused: 90018 already ended is done without asking Telnyx", async () => {
  for (const error of [statusError(422, "90018")]) {
    const calls = [];
    const client = {
      async hangup(...args) {
        calls.push(args);
        throw error;
      },
      async getCall() {
        throw new Error("GET must not be needed when Telnyx says already ended");
      },
    };
    const outcome = await executeSavedCommand(
      {
        id: "cmd_1",
        seq: 1,
        kind: "command",
        callId: "c1",
        command: "hangup",
        params: { type: "hangup", sessionId: "c1", callControlId: CC },
        commandId: "cmd_1",
        atMostOnce: false,
        expiresAt: Date.now() + 30000,
        phase: "due",
        attempts: 0,
      },
      { client, settings: {}, liveReady: true },
    );
    assert.equal(outcome.hungup, true);
    assert.equal(outcome.alreadyEnded, true);
    assert.equal(calls.length, 1);
  }
});

test("hangup refused: 404 and 90015 ask Telnyx first and show plain words when the call is alive", async () => {
  for (const error of [statusError(404), statusError(422, "90015"), statusError(422, "10009")]) {
    const seen = [];
    const aliveClient = {
      async hangup(cc, body) {
        seen.push(["hangup", cc, body]);
        throw error;
      },
      async getCall(cc) {
        seen.push(["getCall", cc]);
        return { data: { state: "bridged" } };
      },
    };
    const alive = await dispatchTelnyxCommand(
      { type: "hangup", sessionId: "c1", callControlId: CC },
      {
        client: aliveClient,
        call: null,
        settings: {},
        mode: "live",
        commandId: "cmd_1",
        row: { commandId: "cmd_1" },
        deps: {},
      },
    );
    assert.equal(alive.hungup, false);
    assert.equal(alive.possiblyOpen, true);
    assert.equal(alive.callState, "bridged");
    assert.deepEqual(seen.map((item) => item[0]), ["hangup", "getCall"]);

    const deadClient = {
      async hangup() {
        throw error;
      },
      async getCall(cc) {
        seen.push(["getCall", cc]);
        return { data: { state: "hangup" } };
      },
    };
    const dead = await dispatchTelnyxCommand(
      { type: "hangup", sessionId: "c1", callControlId: CC },
      {
        client: deadClient,
        call: null,
        settings: {},
        mode: "live",
        commandId: "cmd_2",
        row: { commandId: "cmd_2" },
        deps: {},
      },
    );
    assert.equal(dead.hungup, true);
    assert.equal(dead.alreadyEnded, true);
    assert.equal(dead.callState, "hangup");
  }
});

test("hangup refused: 404 on hangup with a dead call status asks once and finishes ended", async () => {
  const seen = [];
  const client = {
    async hangup() {
      seen.push("hangup");
      throw statusError(404);
    },
    async getCall() {
      seen.push("getCall");
      return { data: { state: "hangup_completed" } };
    },
  };
  const outcome = await dispatchTelnyxCommand(
    { type: "hangup", sessionId: "c1", callControlId: CC },
    {
      client,
      call: null,
      settings: {},
      mode: "live",
      commandId: "cmd_1",
      row: { commandId: "cmd_1" },
      deps: {},
    },
  );
  assert.equal(outcome.hungup, true);
  assert.equal(outcome.alreadyEnded, true);
  assert.deepEqual(seen, ["hangup", "getCall"]);
});

test("hangup refused: a 4xx does not repeat unchanged; GET decides ended or possibly open", async () => {
  const seen = [];
  const client = {
    async hangup(...args) {
      seen.push(["hangup", ...args]);
      throw statusError(400, "10009");
    },
    async getCall(cc) {
      seen.push(["getCall", cc]);
      return { data: { state: "bridged" } };
    },
  };
  const alive = await dispatchTelnyxCommand(
    { type: "hangup", sessionId: "c1", callControlId: CC },
    {
      client,
      call: null,
      settings: {},
      mode: "live",
      commandId: "cmd_1",
      row: { commandId: "cmd_1" },
      deps: {},
    },
  );
  assert.deepEqual(alive, {
    hungup: false,
    possiblyOpen: true,
    callState: "bridged",
    reason: "10009",
  });
  assert.deepEqual(seen.map((item) => item[0]), ["hangup", "getCall"]);

  const endedClient = {
    async hangup() {
      throw statusError(403, "10010");
    },
    async getCall() {
      return { data: { state: "hangup" } };
    },
  };
  const ended = await dispatchTelnyxCommand(
    { type: "hangup", sessionId: "c1", callControlId: CC },
    {
      client: endedClient,
      call: null,
      settings: {},
      mode: "live",
      commandId: "cmd_2",
      row: { commandId: "cmd_2" },
      deps: {},
    },
  );
  assert.equal(ended.hungup, true);
  assert.equal(ended.alreadyEnded, true);
  assert.equal(ended.callState, "hangup");

  // GET says the call is gone: also done. 10027 is the documented 422
  // validation code; 10011 is the rate-limit code and is handled as wait.
  const goneClient = {
    async hangup() {
      throw statusError(422, "10027");
    },
    async getCall() {
      throw statusError(404);
    },
  };
  const gone = await dispatchTelnyxCommand(
    { type: "hangup", sessionId: "c1", callControlId: CC },
    {
      client: goneClient,
      call: null,
      settings: {},
      mode: "live",
      commandId: "cmd_3",
      row: { commandId: "cmd_3" },
      deps: {},
    },
  );
  assert.equal(gone.hungup, true);
  assert.equal(gone.alreadyEnded, true);
});

test("hangup refused: watch and refusal share one Telnyx leg question in the same minute", async () => {
  resetLegAskCache();
  let asks = 0;
  const client = {
    async hangup() {
      throw statusError(400, "10009");
    },
    async request(method, path) {
      asks += 1;
      return { data: { state: "bridged", is_alive: true } };
    },
  };
  const cc = "cc-shared-minute";
  const target = { legId: "l1", callId: "c1", callControlId: cc };
  const base = 1_700_000_000_000;
  const watched = await checkLegWatch(client, target, { now: base });
  assert.equal(watched.outcome, "alive");
  assert.equal(watched.callState, "bridged");
  assert.equal(asks, 1);

  const outcome = await dispatchTelnyxCommand(
    { type: "hangup", sessionId: "c1", callControlId: cc },
    {
      client,
      call: null,
      settings: {},
      mode: "live",
      commandId: "cmd_shared_1",
      row: { commandId: "cmd_shared_1" },
      deps: {},
      now: base + 5_000,
    },
  );
  assert.deepEqual(outcome, {
    hungup: false,
    possiblyOpen: true,
    callState: "bridged",
    reason: "10009",
  });
  assert.equal(asks, 1, "the refusal reused the watch answer inside the minute");

  const later = await checkLegWatch(client, target, { now: base + 60_000 });
  assert.equal(later.outcome, "alive");
  assert.equal(asks, 2, "a new minute asks Telnyx again");
  resetLegAskCache();
});

test("hangup refused: timeout and 5xx throw so the sender repeats the same command id", async () => {
  for (const error of [timeoutError(), statusError(500), statusError(503, "10011")]) {
    const client = {
      async hangup() {
        throw error;
      },
    };
    await assert.rejects(
      () =>
        dispatchTelnyxCommand(
          { type: "hangup", sessionId: "c1", callControlId: CC },
          {
            client,
            call: null,
            settings: {},
            mode: "live",
            commandId: "cmd_1",
            row: { commandId: "cmd_1" },
            deps: {},
          },
        ),
      (thrown) => thrown === error,
    );
  }
});

test("hangup refused: other catches are decided per case", async () => {
  const calls = [];
  const client = {
    async playbackStop() {
      calls.push("playbackStop");
      throw statusError(404);
    },
    async stopStreaming() {
      calls.push("stopStreaming");
      throw statusError(422, "90018");
    },
  };
  const stopped = await dispatchTelnyxCommand(
    { type: "playback_stop", sessionId: "c1", callControlId: CC },
    { client, call: null, settings: {}, mode: "live", commandId: "cmd_1", row: {}, deps: {} },
  );
  assert.equal(stopped.ignored, true);
  const streamStopped = await dispatchTelnyxCommand(
    { type: "stream_stop", sessionId: "c1", callControlId: CC },
    { client, call: null, settings: {}, mode: "live", commandId: "cmd_2", row: {}, deps: {} },
  );
  assert.equal(streamStopped.ignored, true);
  assert.equal(streamStopped.alreadyEnded, true);

  // A timeout on either is unknown and must not look like success.
  for (const type of ["playback_stop", "stream_stop"]) {
    const failing = {
      async playbackStop() {
        throw timeoutError();
      },
      async stopStreaming() {
        throw timeoutError();
      },
    };
    await assert.rejects(() =>
      dispatchTelnyxCommand(
        { type, sessionId: "c1", callControlId: CC },
        { client: failing, call: null, settings: {}, mode: "live", commandId: "cmd_3", row: {}, deps: {} },
      ),
    );
  }
  // Another 4xx on stream_stop is a real failure, not harmless.
  const badStream = {
    async stopStreaming() {
      throw statusError(403, "10010");
    },
  };
  await assert.rejects(() =>
    dispatchTelnyxCommand(
      { type: "stream_stop", sessionId: "c1", callControlId: CC },
      { client: badStream, call: null, settings: {}, mode: "live", commandId: "cmd_4", row: {}, deps: {} },
    ),
  );
  assert.deepEqual(calls, ["playbackStop", "stopStreaming"]);
});

test("hangup refused: 500 retries at once with the same command id and clears on success", async () => {
  const env = await openHangupCenter();
  const { callId, hung } = await hangupQueuedCall(env);
  assert.deepEqual(hung.commandIds, ["cmd_1"]);
  const ids = [];
  let posts = 0;
  const client = {
    async hangup(cc, body) {
      posts += 1;
      ids.push(body.command_id);
      if (posts === 1) throw statusError(500);
    },
  };
  const sender = senderFor(env, client);
  await sender.runOnce(env.clock.now);
  if (env.center.read()["cmd:cmd_1"]?.phase === "due") {
    await sender.runOnce(env.clock.now);
  }
  assert.equal(posts, 2, "a 500 is tried again without waiting");
  assert.deepEqual(ids, ["cmd_1", "cmd_1"], "the retry keeps the same command id");
  const records = env.center.read();
  assert.equal(records["cmd:cmd_1"]?.phase, "sent", "the hang-up row is finished");
  assert.equal(records[`call:${callId}`], undefined);
  assert.equal(records[`history:${callId}`]?.call.state, "ended");
});

test("hangup refused: outbox keeps a hangup row due past MAX_ATTEMPTS until expiry", () => {
  const row = {
    id: "cmd_9",
    seq: 9,
    kind: "command",
    callId: "c1",
    command: "hangup",
    params: { type: "hangup", sessionId: "c1", callControlId: CC },
    commandId: "cmd_9",
    atMostOnce: false,
    expiresAt: 40_000,
    phase: "due",
    attempts: 0,
    leaseUntil: null,
    nextAttemptAt: null,
    result: null,
    createdAt: 10_000,
    sentAt: null,
  };
  let current = row;
  let now = 10_000;
  let count = 0;
  for (let i = 0; i < MAX_ATTEMPTS + 2; i += 1) {
    const outcome = markResult(current, { ok: false, unknown: true, error: "timeout" }, now);
    count += 1;
    if (outcome.phase !== "due") break;
    now = outcome.nextAttemptAt;
    current = outcome;
  }
  assert.equal(current.phase, "due", "hangup retries past MAX_ATTEMPTS while valid");
  assert.ok(current.attempts > MAX_ATTEMPTS);
  assert.ok(count > MAX_ATTEMPTS);
  // Once the next backoff would pass the expiry, the row expires at once.
  const expiring = markResult(
    { ...current, attempts: 2, expiresAt: now + 300 },
    { ok: false, unknown: true, error: "timeout" },
    now,
  );
  assert.equal(expiring.phase, "expired");
});

test("hangup refused: refused once restores the call, shows plain words, then tick retries with a fresh id and confirms", async () => {
  const env = await openHangupCenter();
  const { callId, hung } = await hangupQueuedCall(env);
  assert.deepEqual(hung.commandIds, ["cmd_1"]);
  assert.equal(env.center.read()[`call:${callId}`], undefined);
  assert.ok(env.center.read()[`history:${callId}`]);

  const seen = [];
  const client = {
    async hangup(cc, body) {
      seen.push(["hangup", cc, body.command_id]);
      throw statusError(400, "10009");
    },
    async getCall(cc) {
      seen.push(["getCall", cc]);
      return { data: { state: "bridged" } };
    },
  };
  const sender = senderFor(env, client);
  const first = await sender.runOnce(env.clock.now);
  assert.equal(first.results.length, 1);
  const records = env.center.read();
  const call = records[`call:${callId}`];
  assert.ok(call, "possibly open call is restored to live state");
  assert.equal(records[`history:${callId}`], undefined);
  assert.equal(call.state, "ended");
  assert.equal(call.hangup_possibly_open, true);
  assert.ok(call.hangup_possibly_open_since);
  assert.equal(call.hangup_recheck_attempts, 0);
  const firstDelay = Date.parse(call.hangup_recheck_at) - env.clock.now;
  assert.equal(firstDelay, hangupRecheckDelayMs(callId, 1));
  assert.ok(firstDelay >= 750 && firstDelay <= 1250, `first recheck wait ${firstDelay}`);
  const leg = records[`leg:${call.legs?.[0]?.id ?? ""}`] ??
    Object.values(records).find((value) => value?.work_item_id === callId && value.leg_role === "customer");
  assert.ok(leg);
  assert.equal(leg.possibly_open, true);
  assert.equal(leg.possibly_open_state, "bridged");
  assert.equal(records["cmd:cmd_1"], undefined, "finished row is pruned");
  assert.equal(liveCall(call), true, "staff sees a possibly open call");
  const banner = possiblyOpenCalls({ calls: records[`call:${callId}`] }, "agt_maya");
  assert.equal(banner.length, 1);
  assert.equal(banner[0].id, callId);
  assert.deepEqual(seen, [
    ["hangup", CC, "cmd_1"],
    ["getCall", CC],
  ]);

  // Tick at the scheduled recheck time sends one fresh hangup command id.
  const recheckAt = Date.parse(call.hangup_recheck_at);
  env.clock.now = recheckAt;
  const ticked = await tick(env.center, recheckAt);
  assert.deepEqual(ticked.commandIds, ["cmd_2"]);
  const fresh = env.center.read()["cmd:cmd_2"];
  assert.equal(fresh.command, "hangup");
  assert.equal(fresh.params.callControlId, CC);
  assert.equal(fresh.commandId, "cmd_2");
  assert.notEqual(fresh.commandId, "cmd_1");
  assert.equal(env.center.read()[`call:${callId}`].hangup_recheck_at, null);

  const okClient = {
    async hangup(cc, body) {
      seen.push(["hangup", cc, body.command_id]);
    },
  };
  const okSender = senderFor(env, okClient);
  await okSender.runOnce(recheckAt);
  const after = env.center.read();
  assert.equal(after[`call:${callId}`], undefined);
  assert.equal(after[`cmd:cmd_2`], undefined);
  const history = after[`history:${callId}`];
  assert.ok(history);
  assert.equal(history.call.hangup_possibly_open, false);
  assert.ok(history.call.hangup_confirmed_at);
  assert.equal(history.legs.every((item) => item.possibly_open !== true), true);
  assert.deepEqual(seen.at(-1), ["hangup", CC, "cmd_2"]);
});

test("hangup refused: the first round stays quiet; refused shows the exact words and a fresh round says trying again", async () => {
  const env = await openHangupCenter();
  const { callId, hung } = await hangupQueuedCall(env);
  assert.deepEqual(hung.commandIds, ["cmd_1"]);
  // Quiet first round: the call is not flagged or shown while the first
  // hang-up is in flight, and no warning words are shown yet.
  const pendingCall = env.center.read()[`call:${callId}`];
  assert.equal(pendingCall, undefined);
  assert.equal(hangupNotice(pendingCall), null);
  assert.equal(
    possiblyOpenCalls({ calls: env.center.read()[`call:${callId}`] }, "agt_maya").length,
    0,
  );

  const refusing = {
    async hangup() {
      throw statusError(400, "10009");
    },
    async getCall() {
      return { data: { state: "bridged" } };
    },
  };
  const sender = senderFor(env, refusing);
  await sender.runOnce(env.clock.now);
  let call = env.center.read()[`call:${callId}`];
  assert.equal(call.hangup_possibly_open, true);
  assert.equal(call.hangup_retrying, false);
  const failed = hangupNotice(call);
  assert.equal(failed.status, "failed");
  assert.equal(failed.message, HANGUP_MAYBE_CONNECTED_MESSAGE);
  assert.equal(failed.message, "The caller may still be connected. Try hanging up again.");
  assert.equal(failed.retry, true);

  // A new round (tick recheck) uses the exact "trying again" words.
  const at = Date.parse(call.hangup_recheck_at);
  env.clock.now = at;
  const ticked = await tick(env.center, at);
  assert.equal(ticked.commandIds.length, 1);
  call = env.center.read()[`call:${callId}`];
  assert.equal(call.hangup_retrying, true);
  const retrying = hangupNotice(call);
  assert.equal(retrying.status, "retrying");
  assert.equal(retrying.message, HANGUP_RETRYING_MESSAGE);
  assert.equal(retrying.message, "Hang-up didn't go through. Trying again.");

  // Pressing Hang up again while possibly open also starts a fresh command id.
  const before = ticked.commandIds[0];
  const again = await env.center.submit({ type: "call.hangup", callId });
  assert.equal(again.commandIds.length, 1);
  assert.notEqual(again.commandIds[0], before);
});

test("hangup refused: refused playback_stop never blocks hold or stream start", async () => {
  const now = 1_700_000_000_000;
  const store = new MemoryStore({ records: { meta: { schema: 1 } } });
  const center = await openCenter({
    store,
    plans: {
      "call.confirmControl": () => ({ keys: [], commands: [], result: { ok: true } }),
      "call.recordConference": () => ({ keys: [], commands: [], result: { ok: true } }),
      "call.onStreamStartAccepted": () => ({ keys: [], commands: [], result: { ok: true } }),
      "test.busy-stop": () => ({
        commands: [
          {
            command: "playback_stop",
            callId: "c-stop",
            params: { type: "playback_stop", sessionId: "c-stop", callControlId: CC },
          },
          {
            command: "hold",
            callId: "c-stop",
            params: { type: "hold", sessionId: "c-stop", customerCallControlId: CC },
          },
          {
            command: "stream_start",
            callId: "c-stop",
            params: { type: "stream_start", sessionId: "c-stop", callControlId: CC },
          },
        ],
      }),
    },
    clock: () => now,
  });
  await center.submit({ type: "test.busy-stop" });
  const sent = [];
  const client = {
    async playbackStop() {
      sent.push("playback_stop");
      throw statusError(422, "90045");
    },
    async holdConference(conferenceId, ids) {
      sent.push(["hold", conferenceId, ids]);
    },
    async startStreaming(cc) {
      sent.push(["stream_start", cc]);
      return { data: { stream_id: "stream-1" } };
    },
  };
  const sender = createSender({
    center,
    clock: () => now,
    timeoutMs: 500,
    logger: quietLogger(),
    execute: async (row) =>
      executeSavedCommand(row, {
        client,
        liveReady: true,
        settings: {},
        call: {
          id: "c-stop",
          conference_id: "conf-1",
          conference_participants: [CC],
        },
      }),
  });
  const prevRelay = {
    url: process.env.SOFTPHONE_RELAY_URL,
    secret: process.env.SOFTPHONE_RELAY_SECRET,
  };
  process.env.SOFTPHONE_RELAY_URL = "wss://relay.example.test/ws";
  process.env.SOFTPHONE_RELAY_SECRET = "test-secret";
  try {
    await sender.runOnce(now);
  } finally {
    if (prevRelay.url === undefined) delete process.env.SOFTPHONE_RELAY_URL;
    else process.env.SOFTPHONE_RELAY_URL = prevRelay.url;
    if (prevRelay.secret === undefined) delete process.env.SOFTPHONE_RELAY_SECRET;
    else process.env.SOFTPHONE_RELAY_SECRET = prevRelay.secret;
  }
  assert.ok(sent.includes("playback_stop"), "playback_stop was attempted");
  assert.ok(
    sent.some((item) => Array.isArray(item) && item[0] === "hold"),
    "refused playback_stop did not block hold",
  );
  assert.ok(
    sent.some((item) => Array.isArray(item) && item[0] === "stream_start"),
    "refused playback_stop did not block stream start",
  );
  const rows = Object.values(center.read()).filter(
    (row) => row && typeof row === "object" && row.kind === "command",
  );
  for (const row of rows) {
    assert.notEqual(row.phase, "due", `${row.command} is not stuck due`);
  }
});

test("hangup refused: refused gather_stop never blocks hold or the spoken hold line", async () => {
  const now = 1_700_000_000_000;
  const store = new MemoryStore({ records: { meta: { schema: 1 } } });
  const center = await openCenter({
    store,
    plans: {
      "call.confirmControl": () => ({ keys: [], commands: [], result: { ok: true } }),
      "call.recordConference": () => ({ keys: [], commands: [], result: { ok: true } }),
      "call.onStreamStartAccepted": () => ({ keys: [], commands: [], result: { ok: true } }),
      "test.busy-stop": () => ({
        commands: [
          {
            command: "gather_stop",
            callId: "c-stop",
            params: { type: "gather_stop", sessionId: "c-stop", callControlId: CC },
          },
          {
            command: "speak",
            callId: "c-stop",
            params: {
              type: "speak",
              sessionId: "c-stop",
              callControlId: CC,
              payload: "Our line is full right now.",
            },
          },
          {
            command: "hold",
            callId: "c-stop",
            params: { type: "hold", sessionId: "c-stop", customerCallControlId: CC },
          },
        ],
      }),
    },
    clock: () => now,
  });
  await center.submit({ type: "test.busy-stop" });
  const sent = [];
  const client = {
    async stopGather() {
      sent.push("gather_stop");
      throw statusError(422, "90015");
    },
    async speak(cc, payload) {
      sent.push(["speak", cc, payload]);
    },
    async holdConference(conferenceId, ids) {
      sent.push(["hold", conferenceId, ids]);
    },
  };
  const sender = createSender({
    center,
    clock: () => now,
    timeoutMs: 500,
    logger: quietLogger(),
    execute: async (row) =>
      executeSavedCommand(row, {
        client,
        liveReady: true,
        settings: {},
        call: {
          id: "c-stop",
          conference_id: "conf-1",
          conference_participants: [CC],
        },
      }),
  });
  await sender.runOnce(now);
  assert.ok(sent.includes("gather_stop"), "gather_stop was attempted");
  assert.ok(
    sent.some((item) => Array.isArray(item) && item[0] === "speak"),
    "refused gather_stop did not block the hold line",
  );
  assert.ok(
    sent.some((item) => Array.isArray(item) && item[0] === "hold"),
    "refused gather_stop did not block hold",
  );
  const rows = Object.values(center.read()).filter(
    (row) => row && typeof row === "object" && row.kind === "command",
  );
  for (const row of rows) {
    assert.notEqual(row.phase, "due", `${row.command} is not stuck due`);
  }
});

test("hangup refused: no reply repeats the same id across a restart until expiry marks it possibly open", async () => {
  const env = await openHangupCenter();
  const { callId, hung } = await hangupQueuedCall(env);
  assert.deepEqual(hung.commandIds, ["cmd_1"]);
  const start = env.clock.now;
  const ids = [];
  const timeoutClient = {
    async hangup(cc, body) {
      ids.push(body.command_id);
      throw timeoutError();
    },
  };
  const first = senderFor(env, timeoutClient);
  await first.runOnce(start);
  let records = env.center.read();
  assert.equal(records["cmd:cmd_1"].phase, "due");
  assert.equal(records["cmd:cmd_1"].attempts, 1);
  assert.equal(ids.every((id) => id === "cmd_1"), true);

  // Restart: a new Center from the same store and a new sender.
  const restarted = await openHangupCenter({ store: env.store, now: env.clock.now });
  restarted.clock.now = env.clock.now;
  const second = senderFor(restarted, timeoutClient);
  let guard = 0;
  while (restarted.clock.now < start + 30_000 && guard < 60) {
    guard += 1;
    const row = restarted.center.read()["cmd:cmd_1"];
    if (!row) break;
    restarted.clock.now = Math.max(restarted.clock.now, row.nextAttemptAt ?? restarted.clock.now);
    if (restarted.clock.now > start + 30_000) restarted.clock.now = Math.min(restarted.clock.now, start + 30_000);
    await second.runOnce(restarted.clock.now);
    if (guard >= 1 && restarted.center.read()["cmd:cmd_1"]?.phase === "due" &&
        restarted.center.read()["cmd:cmd_1"]?.attempts > MAX_ATTEMPTS) {
      assert.equal(ids.every((id) => id === "cmd_1"), true);
    }
  }
  records = restarted.center.read();
  assert.equal(records["cmd:cmd_1"], undefined, "expired row is finished");
  assert.ok(ids.length > MAX_ATTEMPTS, `retried past MAX_ATTEMPTS (${ids.length})`);
  assert.equal(ids.every((id) => id === "cmd_1"), true, "same command id for every retry");
  const call = records[`call:${callId}`];
  assert.ok(call, "possibly open event always fires after expiry");
  assert.equal(call.hangup_possibly_open, true);
  assert.ok(call.hangup_recheck_at);
  assert.ok(Date.parse(call.hangup_recheck_at) > restarted.clock.now);
});

test("hangup refused: a row that expires between attempts still marks the call possibly open without sending", async () => {
  const env = await openHangupCenter();
  const { callId } = await hangupQueuedCall(env);
  const start = env.clock.now;
  let sends = 0;
  const timeoutClient = {
    async hangup() {
      sends += 1;
      throw timeoutError();
    },
  };
  const sender = senderFor(env, timeoutClient);
  await sender.runOnce(start);
  assert.equal(sends, 1);
  const expiry = start + 30_000;
  env.clock.now = expiry;
  await sender.runOnce(expiry);
  assert.equal(sends, 1, "expired hangup is not sent again");
  const records = env.center.read();
  assert.equal(records["cmd:cmd_1"], undefined);
  const call = records[`call:${callId}`];
  assert.ok(call);
  assert.equal(call.hangup_possibly_open, true);
});

test("hangup refused: rechecks grow with bounded deterministic randomness and keep a fresh id every time", async () => {
  const ids = Array.from({ length: 24 }, (_, i) => `delay-call-${i}`);
  const firstDelays = ids.map((id) => hangupRecheckDelayMs(id, 1));
  assert.equal(new Set(firstDelays).size > 1, true, "randomness differs by call");
  for (let attempt = 1; attempt <= 8; attempt += 1) {
    const base = Math.min(30_000, 1000 * 2 ** (attempt - 1));
    for (const id of ids.slice(0, 4)) {
      const delay = hangupRecheckDelayMs(id, attempt);
      assert.equal(delay, hangupRecheckDelayMs(id, attempt), "deterministic per call/attempt");
      assert.ok(delay >= Math.ceil(base * 0.75) && delay <= Math.min(30_000, Math.ceil(base * 1.25)), `attempt ${attempt} delay ${delay}`);
      if (attempt > 1) {
        assert.ok(delay > hangupRecheckDelayMs(id, attempt - 1), "wait grows each recheck");
      }
    }
  }

  // Two more refused rechecks schedule later checks and use new ids each time.
  const env = await openHangupCenter();
  const { callId } = await hangupQueuedCall(env);
  const seenIds = [];
  const refuseAlive = {
    async hangup(cc, body) {
      seenIds.push(body.command_id);
      throw statusError(400, "10009");
    },
    async getCall() {
      return { data: { state: "awake" } };
    },
  };
  const sender = senderFor(env, refuseAlive);
  await sender.runOnce(env.clock.now);
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    let records = env.center.read();
    let call = records[`call:${callId}`];
    if (!call || call.hangup_possibly_open !== true) break;
    const at = Date.parse(call.hangup_recheck_at);
    env.clock.now = at;
    const ticked = await tick(env.center, at);
    assert.equal(ticked.commandIds.length, 1, "each recheck sends one fresh hangup");
    records = env.center.read();
    call = records[`call:${callId}`];
    const recheckRow = records[`cmd:${ticked.commandIds[0]}`];
    assert.equal(recheckRow.command, "hangup");
    assert.equal(recheckRow.params.callControlId, CC);
    await sender.runOnce(at);
    records = env.center.read();
    call = records[`call:${callId}`];
    if (call?.hangup_possibly_open === true) {
      const delay = Date.parse(call.hangup_recheck_at) - at;
      assert.equal(delay, hangupRecheckDelayMs(callId, attempt + 1));
      assert.equal(call.hangup_recheck_attempts, attempt);
    }
  }
  assert.equal(new Set(seenIds).size, seenIds.length, "every attempt uses a fresh command id");
  assert.equal(seenIds.length >= 3, true);
});

test("hangup refused: a webhook hangup confirms a possibly open call", async () => {
  const env = await openHangupCenter();
  const { callId } = await hangupQueuedCall(env);
  const refusing = {
    async hangup() {
      throw statusError(422, "10009");
    },
    async getCall() {
      return { data: { state: "bridged" } };
    },
  };
  await senderFor(env, refusing).runOnce(env.clock.now);
  assert.equal(env.center.read()[`call:${callId}`].hangup_possibly_open, true);
  await env.center.submit({
    type: "call.hangupReceived",
    callControlId: CC,
    hangupCause: "normal_clearing",
  });
  const records = env.center.read();
  assert.equal(records[`call:${callId}`], undefined);
  assert.ok(records[`history:${callId}`]);
  assert.equal(records[`history:${callId}`].call.hangup_possibly_open, false);
});
