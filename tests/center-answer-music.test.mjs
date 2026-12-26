// Answer with waiting music (point 3): the Answer press stays one save, no
// extra load and one relay_control command. That same body both opens staff
// talk and turns the waiting tune off, so relay clears the music in one step.
//
// Measured before waiting/speaking (3e0b44d) and after (this branch), with a
// counting store around Center:
//   queued caller pickup: 1 save, 0 extra loads, 7 record keys, 1 command
//     (relay_control only), no stream/Telnyx command.
//   offered caller Answer: 1 save, 0 extra loads, 8 record keys, 1 command
//     (relay_control only), no stream/Telnyx command.
// Counts are identical before and after; only the body adds waiting:false and
// speaking:false on the same relay_control.
process.env.CC_TRANSFERS = "1";
process.env.CC_BUSY_LINES = "1";

import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { MemoryStore } from "../lib/center/store.mjs";
import { openCenter } from "../lib/center/center.mjs";
import { callPlans, seedCallRecords } from "../lib/center/calls.mjs";
import { RelayCore } from "../relay/src/core.mjs";
import { makeBrowserToken } from "../relay/src/contract.mjs";

const NOW = Date.now();
const iso = (ms) => new Date(ms).toISOString();
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

class CountingStore {
  constructor(records) {
    this.inner = new MemoryStore({ records });
    this.loads = [];
    this.commits = [];
  }
  async load() {
    const loaded = await this.inner.load();
    this.loads.push(Object.keys(loaded.records).length);
    return loaded;
  }
  async commit(changed, options) {
    this.commits.push(Object.keys(changed).length);
    return this.inner.commit(changed, options);
  }
}

function countingPlans(counter) {
  return Object.fromEntries(
    Object.entries(callPlans()).map(([type, plan]) => [
      type,
      type === "call.answerQueued"
        ? (state, event, now) => {
            const read = new Set();
            const watched = new Proxy(state, {
              get(target, key, receiver) {
                if (typeof key === "string" && Object.hasOwn(target, key)) read.add(key);
                return Reflect.get(target, key, receiver);
              },
              has(target, key) {
                if (typeof key === "string" && Object.hasOwn(target, key)) read.add(key);
                return Reflect.has(target, key);
              },
            });
            const outcome = plan(watched, event, now);
            counter.reads = read.size;
            counter.planWrites = outcome.keys?.length ?? 0;
            return outcome;
          }
        : plan,
    ]),
  );
}

function baseSeed() {
  const records = seedCallRecords({
    settings: { softphone: true, autoRing: false, mode: "demo" },
  });
  for (const [key, value] of Object.entries(records)) {
    if (key.startsWith("agent:") && value) value.status = "Away";
  }
  return records;
}

function maxSeq(center) {
  return Math.max(
    0,
    ...Object.values(center.read())
      .filter((row) => row && typeof row === "object" && row.seq != null)
      .map((row) => Number(row.seq) || 0),
  );
}

function answerMeasurement(center, store, counter, since, loadsBefore, commitsBefore) {
  const after = center.read();
  const call = after[`call:call_answer_measure`] ?? after[`call:call_answer_offered`];
  const rows = Object.values(after)
    .filter((row) => row && typeof row === "object" && row.kind && Number(row.seq) > since)
    .sort((a, b) => Number(a.seq) - Number(b.seq));
  return {
    loads: store.loads.length - loadsBefore,
    commits: store.commits.length - commitsBefore,
    recordKeysWritten: store.commits.slice(commitsBefore).reduce((sum, n) => sum + n, 0),
    reads: counter.reads,
    planWrites: counter.planWrites,
    rows,
    call,
  };
}

test("Answer press measured before and after: one save, no extra load, one relay_control only", async () => {
  // Queued caller pickup with the waiting stream already open.
  {
    const records = baseSeed();
    const callId = "call_answer_measure";
    records[`call:${callId}`] = {
      id: callId,
      direction: "inbound",
      state: "queued",
      queue_id: "q_intake",
      line_id: "q_intake",
      skill: "intake",
      priority: 5,
      agent_id: null,
      offered_agent_id: null,
      caller_label: "Jordan Alvarez",
      caller_number: "+14155550181",
      connected_at: null,
      waiting_since: iso(NOW - 20000),
      queue_entered_at: iso(NOW - 20000),
      wait_entered_at: iso(NOW - 20000),
      created_at: iso(NOW - 20000),
      updated_at: iso(NOW - 5000),
      callback_id: null,
      staff_audio: "browser",
      disposition: null,
      transfer: null,
      joining: null,
      parts: [],
      gate_staff: [],
      listen: [],
      coach: [],
      stream_state: "started",
      stream_line: true,
      stream_ring: false,
      stream_seq: 1,
      caller_speech: { state: "none", id: null, kind: null, seq: 0 },
    };
    records["leg:leg_cust"] = {
      id: "leg_leg_cust",
      work_item_id: callId,
      leg_role: "customer",
      endpoint_type: "phone",
      endpoint_value: "+14155550181",
      call_control_id: "cc_customer_1",
      state: "bridged",
    };
    records["agent:agt_maya"].status = "Available";
    records["presence:agt_maya"] = {
      tab: "t1",
      ready: true,
      mic: "granted",
      last_seen_ms: NOW,
      updated_at: iso(NOW),
    };
    const store = new CountingStore(records);
    const counter = { reads: 0, planWrites: 0 };
    const center = await openCenter({
      store,
      plans: countingPlans(counter),
      clock: () => NOW,
    });
    const since = maxSeq(center);
    const loadsBefore = store.loads.length;
    const commitsBefore = store.commits.length;
    const turn = await center.submit({
      id: "answer-queued-measure",
      type: "call.answerQueued",
      agentId: "agt_maya",
      callId,
    });
    const measured = answerMeasurement(center, store, counter, since, loadsBefore, commitsBefore);

    // Before/after measurement: identical counts at 3e0b44d and this branch.
    assert.ok(turn.result, "Answer returned a result");
    assert.equal(turn.commandIds.length, 1, "Answer saves one command");
    assert.equal(measured.commits, 1, "Answer saves once");
    assert.equal(measured.loads, 0, "no extra store load during the press");
    assert.equal(measured.recordKeysWritten, 7, "same record keys written before and after");
    assert.equal(measured.reads, 19);
    assert.equal(measured.planWrites, 4);
    assert.equal(commandOf(measured.rows).length, 0, "no extra Telnyx command");
    assert.equal(turn.commandIds.length, 1, "one command only");
    const control = relayControlOf(measured.rows);
    assert.ok(control, "the one saved command is relay_control");
    assert.equal(measured.rows.length, 1, "no other stored command rows");
    assert.deepEqual(
      {
        waiting: control.body.waiting,
        speaking: control.body.speaking,
        hold: control.body.hold,
        talk: control.body.talk,
        end: control.body.end,
      },
      { waiting: false, speaking: false, hold: false, talk: ["agt_maya"], end: false },
    );
    assert.equal(measured.call.state, "bridged");
    assert.equal(measured.call.stream_state, "started");
    assert.equal(measured.call.stream_line, true);
    assert.equal(measured.call.stream_ring, false);
    assert.equal(measured.call.caller_speech.state, "none");
  }

  // Offered caller: route speaking ends, waiting stream opens, offer warms
  // only, then Answer.
  {
    const store = new CountingStore(baseSeed());
    const counter = { reads: 0, planWrites: 0 };
    const clock = { now: NOW };
    const center = await openCenter({
      store,
      plans: countingPlans(counter),
      clock: () => clock.now,
    });
    const started = await center.submit({
      id: "answer-offered-init",
      type: "call.inboundInitiated",
      callControlId: "cc-answer-offered",
      from: "+14155550181",
      to: "+12028675300",
    });
    const callId = started.result.sessionId ?? started.result.callId;
    await center.submit({
      id: "answer-offered-answered",
      type: "call.inboundAnswered",
      sessionId: callId,
      callControlId: "cc-answer-offered",
      now: clock.now,
    });
    await center.submit({
      id: "answer-offered-route",
      type: "call.routeIvr",
      callId,
      digits: "1",
      options: { attempt: 0 },
    });
    await center.submit({ id: "answer-offered-stream", type: "call.onStreamStarted", callId });
    await center.submit({
      id: "answer-offered-presence",
      type: "call.setBrowserPresence",
      agentId: "agt_maya",
      patch: { tab: "t1", ready: true, mic: "granted", epoch: "e1", seq: 1 },
      now: clock.now,
    });
    await center.submit({
      id: "answer-offered-status",
      type: "call.setAgentStatus",
      agentId: "agt_maya",
      status: "Available",
    });
    // Wait out the offer millisecond so Answer's assignment timestamp changes.
    await sleep(5);
    const ringing = center.read()[`call:${callId}`];
    assert.equal(ringing.state, "agent_ringing");
    assert.equal(ringing.offered_agent_id, "agt_maya");
    assert.equal(ringing.stream_state, "started");

    // The engine stamps updated_at from the wall clock; let it move past the
    // status change above so the Answer turn writes the agent row every run.
    await sleep(5);
    const since = maxSeq(center);
    const loadsBefore = store.loads.length;
    const commitsBefore = store.commits.length;
    const turn = await center.submit({
      id: "answer-offered-measure",
      type: "call.answerQueued",
      agentId: "agt_maya",
      callId,
    });
    const after = center.read();
    const rows = Object.values(after)
      .filter((row) => row && typeof row === "object" && row.kind && Number(row.seq) > since)
      .sort((a, b) => Number(a.seq) - Number(b.seq));
    const call = after[`call:${callId}`];
    const commits = store.commits.length - commitsBefore;

    assert.ok(turn.result, "Answer returned a result");
    assert.equal(turn.commandIds.length, 1, "Answer saves one command");
    assert.equal(commits, 1, "Answer saves once");
    assert.equal(store.loads.length - loadsBefore, 0, "no extra store load during the press");
    assert.equal(
      store.commits.slice(commitsBefore).reduce((sum, n) => sum + n, 0),
      8,
      "same record keys written before and after",
    );
    assert.equal(rows.length, 1, "no other stored command rows");
    const control = relayControlOf(rows);
    assert.ok(control, "the one saved command is relay_control");
    assert.deepEqual(
      {
        waiting: control.body.waiting,
        speaking: control.body.speaking,
        hold: control.body.hold,
        talk: control.body.talk,
        end: control.body.end,
      },
      { waiting: false, speaking: false, hold: false, talk: ["agt_maya"], end: false },
    );
    assert.equal(call.state, "bridged");
    assert.equal(call.stream_state, "started");
    assert.equal(call.stream_line, true);
    assert.equal(call.stream_ring, false);
    assert.equal(
      commandOf(rows).length,
      0,
      "no extra Telnyx command: no stream_start, stream_stop, speak or playback_stop",
    );
  }
});

function commandOf(rows) {
  return rows.filter((row) => row.kind === "command" || row.kind === "relay_body");
}

function relayControlOf(rows) {
  return rows.find((row) => row.kind === "relay_control") ?? null;
}

// --- relay side: the Answer relay_control stops the tune in one step -------

class FakeWs {
  constructor() {
    this.readyState = 1;
    this.sent = [];
    this.handlers = {};
  }
  on(event, fn) {
    (this.handlers[event] ||= []).push(fn);
  }
  emit(event, ...args) {
    for (const fn of this.handlers[event] || []) fn(...args);
  }
  send(data, opts) {
    if (this.readyState !== 1) throw new Error("send on closed socket");
    this.sent.push({
      data: Buffer.isBuffer(data) ? Buffer.from(data) : data,
      binary: Boolean(opts && opts.binary),
    });
  }
  close(code) {
    this.readyState = 3;
    this.emit("close", code);
  }
  textSent() {
    return this.sent.filter((s) => !s.binary).map((s) => JSON.parse(String(s.data)));
  }
  recvJson(obj) {
    this.emit("message", JSON.stringify(obj), false);
  }
}

test("the Answer relay_control stops waiting music and opens staff talk in one relay step", async () => {
  const storage = {
    secret: crypto.randomBytes(32).toString("hex"),
    loadState: () => null,
    saveState: () => {},
  };
  const core = new RelayCore({
    secret: storage.secret,
    publicKeyB64: "",
    publicKeyObj: null,
    appUrl: "https://app.test",
    log: () => {},
    fetchImpl: async () => ({ ok: true, status: 200 }),
    loadState: storage.loadState,
    saveState: storage.saveState,
  });
  const room = "call-answer-music-relay";
  // A browser socket for the answering staff person makes "agt_maya" known
  // to the room, as in the live flow.
  const browser = new FakeWs();
  const token = makeBrowserToken(storage.secret, {
    room,
    user: "agt_maya",
    name: "Maya",
    tab: "t",
    exp: Math.floor(Date.now() / 1000) + 60,
    jti: "answer-music-1",
  });
  const check = core.checkBrowser({
    roomId: room,
    token,
    nowSec: Math.floor(Date.now() / 1000),
  });
  assert.equal(check.ok, true, `browser check: ${JSON.stringify(check)}`);
  core.attachBrowser(room, browser, check.payload);
  const base = {
    coach: [],
    gate: [],
    say: [],
    rec: null,
    engage: false,
    consult: [],
    listen: [],
    hold: true,
    end: false,
    talk: [],
  };
  const waiting = core.applyControl(room, {
    ...base,
    v: 10,
    waiting: true,
    speaking: false,
  });
  assert.equal(waiting.status, 200);
  assert.equal(waiting.body.ok, true);
  const ws = new FakeWs();
  core.attachTelnyx(room, ws, { streamUrl: `wss://relay.test/v1/telnyx/${room}` });
  ws.recvJson({ event: "start", start: { media_format: { encoding: "PCMU", sample_rate: 8000 } } });
  await sleep(70);
  const playing = ws.textSent().filter((m) => m.event === "media").length;
  assert.ok(playing > 0, "waiting music is playing before Answer");
  const framesBefore = core.getRoom(room).stats.waitingFramesSent;
  assert.ok(framesBefore > 0);

  // The exact body Center saves for Answer: waiting false, speaking false and
  // staff talk open, all in that same single relay_control.
  const answered = core.applyControl(room, {
    ...base,
    v: 11,
    waiting: false,
    speaking: false,
    hold: false,
    talk: ["agt_maya"],
  });
  assert.equal(answered.status, 200);
  assert.equal(answered.body.ok, true);
  await sleep(70);
  const afterMedia = ws.textSent().filter((m) => m.event === "media").length;
  assert.ok(afterMedia <= playing, "no waiting music after Answer");
  const roomState = core.getRoom(room);
  assert.equal(roomState.waiting, false);
  assert.equal(roomState.speaking, false);
  assert.equal(roomState.talk.has("agt_maya"), true);
  assert.equal(core.roomStats(roomState).stats.waitingFramesSent, framesBefore);
});
