// Clip player: ordered PCMU frames over fake timers. No sockets or audio.
import test from "node:test";
import assert from "node:assert/strict";
import { ClipPlayer } from "../src/clips.mjs";
import { SOUND_FRAME_BYTES } from "../src/contract.mjs";

function frame(fill) {
  return Buffer.alloc(SOUND_FRAME_BYTES, fill);
}

function makeClock() {
  const intervals = new Map();
  let seq = 0;
  return {
    intervals,
    setInterval(fn, ms) {
      const handle = { id: ++seq, fn, ms, cleared: false };
      intervals.set(handle.id, handle);
      return handle;
    },
    clearInterval(handle) {
      if (handle) handle.cleared = true;
      intervals.delete(handle?.id);
    },
    tick() {
      for (const [id, handle] of [...intervals]) {
        if (intervals.has(id)) handle.fn();
      }
    },
    get size() { return intervals.size; },
  };
}

function makePlayer(clipMap = {}, overrides = {}) {
  const clock = makeClock();
  const sent = [];
  const events = [];
  const loaded = [];
  const player = new ClipPlayer({
    callId: "call-1",
    loadClip(id) {
      loaded.push(id);
      const value = clipMap[id];
      if (value instanceof Error) throw value;
      return value;
    },
    sendFrame(buf, meta) {
      if (overrides.sendFrame) {
        const out = overrides.sendFrame(buf, meta);
        if (out === false) return false;
      }
      sent.push({ buf: Buffer.from(buf), meta });
      return true;
    },
    onEvent(event) { events.push(event); },
    setInterval: clock.setInterval,
    clearInterval: clock.clearInterval,
  });
  return { player, clock, sent, events, loaded };
}

test("say plays clips in order at 20 ms per frame, first frame at once, done after final slot", () => {
  const a = Buffer.concat([frame(1), frame(2)]);
  const b = Buffer.concat([frame(3)]);
  const { player, clock, sent, events, loaded } = makePlayer({ a, b });

  assert.equal(player.active, false);
  player.say(["a", "b"]);
  assert.equal(player.active, true);
  assert.deepEqual(loaded, ["a", "b"]);
  assert.equal(clock.size, 1);
  const handle = [...clock.intervals.values()][0];
  assert.equal(handle.ms, 20);
  assert.equal(sent.length, 1, "first frame sent immediately");
  assert.deepEqual(sent[0].buf, frame(1));
  assert.equal(sent[0].buf.length, SOUND_FRAME_BYTES);
  assert.equal(sent[0].meta.clipId, "a");
  assert.deepEqual(events, []);

  clock.tick();
  assert.equal(sent.length, 2);
  assert.deepEqual(sent[1].buf, frame(2));
  assert.equal(sent[1].meta.clipId, "a");

  clock.tick();
  assert.equal(sent.length, 3);
  assert.deepEqual(sent[2].buf, frame(3));
  assert.equal(sent[2].meta.clipId, "b");
  assert.equal(events.length, 0, "done waits for the last frame's 20 ms slot");

  clock.tick();
  assert.equal(sent.length, 3, "no frames after the list is finished");
  assert.equal(player.active, false);
  assert.equal(clock.size, 0);
  assert.deepEqual(events, [
    { type: "say_done", callId: "call-1", reason: "ended", clips: ["a", "b"] },
  ]);

  clock.tick();
  assert.equal(events.length, 1);
});

test("a new say replaces the list, cuts the old one, and restarts from its first clip", () => {
  const a = Buffer.concat([frame(1), frame(2), frame(3)]);
  const b = Buffer.concat([frame(9)]);
  const { player, clock, sent, events, loaded } = makePlayer({ a, b });

  player.say(["a"]);
  assert.equal(sent.length, 1);
  clock.tick();
  assert.equal(sent.length, 2);

  player.say(["b"]);
  assert.deepEqual(events, [
    { type: "say_done", callId: "call-1", reason: "cut", clips: ["a"] },
  ]);
  assert.equal(sent.length, 3);
  assert.deepEqual(sent[2].buf, frame(9));
  assert.equal(sent[2].meta.clipId, "b");
  assert.equal(clock.size, 1, "old timer replaced, not stacked");

  clock.tick(); // b's only frame slot ends
  assert.equal(events.length, 2);
  assert.equal(events[1].reason, "ended");
  assert.deepEqual(events[1].clips, ["b"]);
  assert.equal(player.active, false);

  player.say(["a"]);
  assert.equal(loaded.filter((x) => x === "a").length, 2, "loads the clip again on replay");
  assert.deepEqual(sent.at(-1).buf, frame(1), "replay starts from the first frame");
  assert.equal(player.active, true);
});

test("an empty say cuts the active list and starts nothing; idle empty say is silent", () => {
  const a = Buffer.concat([frame(1)]);
  const { player, clock, sent, events } = makePlayer({ a });

  player.say([]);
  assert.equal(player.active, false);
  assert.equal(clock.size, 0);
  assert.deepEqual(events, []);
  assert.equal(sent.length, 0);

  player.say(["a"]);
  const before = sent.length;
  player.say([]);
  assert.deepEqual(events, [
    { type: "say_done", callId: "call-1", reason: "cut", clips: ["a"] },
  ]);
  assert.equal(sent.length, before);
  assert.equal(player.active, false);
  assert.equal(clock.size, 0);
  clock.tick();
  assert.equal(sent.length, before);
});

test("cut stops the list with the given reason; answer and hangup use it; idle cut does nothing", () => {
  const a = Buffer.concat([frame(1), frame(2), frame(3)]);
  const { player, clock, sent, events } = makePlayer({ a });

  player.cut("answer");
  assert.deepEqual(events, []);

  player.say(["a"]);
  player.cut("answer");
  assert.equal(player.active, false);
  assert.equal(clock.size, 0);
  assert.deepEqual(events, [
    { type: "say_done", callId: "call-1", reason: "answer", clips: ["a"] },
  ]);
  const before = sent.length;
  clock.tick();
  assert.equal(sent.length, before);

  player.say(["a"]);
  player.cut();
  assert.equal(events.length, 2);
  assert.equal(events[1].reason, "cut");
});

test("missing clips are skipped and reported, remaining clips play without a silent gap", () => {
  const good = Buffer.concat([frame(5), frame(6)]);
  const later = Buffer.concat([frame(7)]);
  const { player, clock, sent, events, loaded } = makePlayer({
    good,
    missing: null,
    broken: new Error("disk"),
    later,
  });

  player.say(["missing", "good", "broken", "later"]);
  assert.deepEqual(loaded, ["missing", "good", "broken", "later"]);
  assert.deepEqual(events, [
    { type: "clip_missing", callId: "call-1", clipId: "missing" },
    { type: "clip_missing", callId: "call-1", clipId: "broken" },
  ]);
  assert.equal(sent.length, 1);
  assert.deepEqual(sent[0].buf, frame(5));
  clock.tick();
  assert.deepEqual(sent[1].buf, frame(6));
  clock.tick();
  assert.deepEqual(sent[2].buf, frame(7), "next clip frame follows with no gap");
  clock.tick();
  assert.equal(events.at(-1).type, "say_done");
  assert.equal(events.at(-1).reason, "missing");
  assert.deepEqual(events.at(-1).clips, ["missing", "good", "broken", "later"]);
  assert.deepEqual(events.at(-1).missing, ["missing", "broken"]);
  assert.equal(player.active, false);
});

test("a list with only missing clips reports missing and ends at once without a timer", () => {
  const { player, clock, sent, events } = makePlayer({ empty: Buffer.alloc(0) });
  player.say(["nope", "empty"]);
  assert.equal(sent.length, 0);
  assert.equal(clock.size, 0);
  assert.equal(player.active, false);
  assert.deepEqual(events, [
    { type: "clip_missing", callId: "call-1", clipId: "nope" },
    { type: "clip_missing", callId: "call-1", clipId: "empty" },
    {
      type: "say_done",
      callId: "call-1",
      reason: "missing",
      clips: ["nope", "empty"],
      missing: ["nope", "empty"],
    },
  ]);
});

test("a short last frame is padded with PCMU silence; frame arrays are accepted", () => {
  const short = Buffer.from([1, 2, 3]);
  const frames = [frame(8), frame(9)];
  const { player, clock, sent, events } = makePlayer({ short, frames });

  player.say(["short", "frames"]);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].buf.length, SOUND_FRAME_BYTES);
  assert.equal(sent[0].buf[0], 1);
  assert.equal(sent[0].buf[2], 3);
  assert.equal(sent[0].buf[3], 0xff);
  assert.equal(sent[0].buf[159], 0xff);
  clock.tick(); // end of short clip, first frame of frames
  assert.deepEqual(sent[1].buf, frame(8));
  clock.tick();
  assert.deepEqual(sent[2].buf, frame(9));
  clock.tick();
  assert.equal(events.length, 1);
  assert.equal(events[0].reason, "ended");
});

test("a send failure stops the list at once and reports failed", () => {
  const a = Buffer.concat([frame(1), frame(2), frame(3)]);
  const { player, clock, sent, events } = makePlayer({ a }, {
    sendFrame(buf) { return buf[0] !== 2; },
  });

  player.say(["a"]);
  assert.equal(sent.length, 1);
  clock.tick();
  assert.equal(sent.length, 1, "failing frame was not sent");
  assert.equal(player.active, false);
  assert.equal(clock.size, 0);
  assert.deepEqual(events, [
    { type: "say_done", callId: "call-1", reason: "failed", clips: ["a"] },
  ]);
  clock.tick();
  assert.equal(sent.length, 1);
});

test("a throw from sendFrame is treated as a failed list, and onEvent errors do not wedge the player", () => {
  const a = Buffer.concat([frame(1)]);
  const clock = makeClock();
  const events = [];
  const player = new ClipPlayer({
    callId: "call-2",
    loadClip: () => a,
    sendFrame: () => { throw new Error("socket gone"); },
    onEvent: (e) => events.push(e),
    setInterval: clock.setInterval,
    clearInterval: clock.clearInterval,
  });
  player.say(["a"]);
  assert.equal(player.active, false);
  assert.equal(events[0].reason, "failed");
  assert.equal(clock.size, 0);

  const loud = new ClipPlayer({
    callId: "call-3",
    loadClip: () => a,
    sendFrame: () => true,
    onEvent: () => { throw new Error("listener broke"); },
    setInterval: clock.setInterval,
    clearInterval: clock.clearInterval,
  });
  assert.doesNotThrow(() => { loud.say(["a"]); loud.cut("answer"); });
  assert.equal(loud.active, false);
});

test("say_id is carried on say_done for ended, cut, answer, empty, failed and missing-only lists", () => {
  const a = Buffer.concat([frame(1), frame(2)]);
  const { player, clock, sent, events } = makePlayer({ a });

  player.say(["a"], "s1");
  assert.equal(player.sayId, "s1");
  clock.tick();
  clock.tick();
  assert.deepEqual(events[0], {
    type: "say_done", callId: "call-1", sayId: "s1", reason: "ended", clips: ["a"],
  });

  player.say(["a"], "s2");
  player.cut("answer");
  assert.deepEqual(events[1], {
    type: "say_done", callId: "call-1", sayId: "s2", reason: "answer", clips: ["a"],
  });

  player.say(["a"], "s3");
  player.say(["a"], "s4");
  assert.deepEqual(events[2], {
    type: "say_done", callId: "call-1", sayId: "s3", reason: "cut", clips: ["a"],
  });
  player.say([]);
  assert.deepEqual(events[3], {
    type: "say_done", callId: "call-1", sayId: "s4", reason: "cut", clips: ["a"],
  });

  player.say(["missing"], "s5");
  assert.deepEqual(events.slice(4), [
    { type: "clip_missing", callId: "call-1", clipId: "missing" },
    {
      type: "say_done",
      callId: "call-1",
      sayId: "s5",
      reason: "missing",
      clips: ["missing"],
      missing: ["missing"],
    },
  ]);

  sent.length = 0;
  const failing = makePlayer({ a }, { sendFrame: () => false });
  failing.player.say(["a"], "s6");
  assert.deepEqual(failing.events, [
    { type: "say_done", callId: "call-1", sayId: "s6", reason: "failed", clips: ["a"] },
  ]);

  // Without a say id the old event shape stays exact.
  const plain = makePlayer({ a });
  plain.player.say(["a"]);
  assert.equal(plain.player.sayId, null);
  plain.player.cut();
  assert.deepEqual(plain.events, [
    { type: "say_done", callId: "call-1", reason: "cut", clips: ["a"] },
  ]);
});

test("missing hook configuration is refused early", () => {
  assert.throws(() => new ClipPlayer({}), /loadClip/);
  assert.throws(() => new ClipPlayer({ loadClip: () => null }), /sendFrame/);
});
