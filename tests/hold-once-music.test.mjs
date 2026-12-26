import test from "node:test";
import assert from "node:assert/strict";
import { openWorld } from "./helpers/full-world.mjs";
import { makeHoldFrame } from "../relay/src/hold-sound.mjs";
import { boostStaffFrame } from "../relay/src/staff-gain.mjs";

test("hold-once local world with the real relay: Hold plays caller music with no staff leak; Resume stops music and both sides hear each other", async () => {
  const world = await openWorld({ mode: "process" });
  try {
    await world.connect("agt_maya", { join: false });
    const callId = await world.callIn();
    const call = () => world.app.center.read()[`call:${callId}`];
    await world.join("agt_maya");
    const answered = await world.route("agt_maya", "POST", "/api/calls", {
      action: "answer",
      callId,
    });
    assert.equal(answered.status, 200, await answered.clone().text());
    await world.pump();
    await world.attachCaller();
    await world.join("agt_maya");
    await world.pump();

    const maya = world.clients.agt_maya;
    const room = () => world.core.rooms.get(callId);
    const staffMarker = Buffer.alloc(160, 0x44);
    const boosted = boostStaffFrame(staffMarker);

    const beforeTalk = world.callerHears().length;
    for (let i = 0; i < 3; i++) {
      maya.engine.onMedia(staffMarker, i, Date.now() >>> 0);
    }
    await world.pump();
    await new Promise((r) => setTimeout(r, 40));
    assert.ok(
      world.callerHears().slice(beforeTalk).some((f) => Buffer.compare(f, boosted) === 0),
      "caller hears Maya before Hold",
    );

    // Press Hold: page local hold silences the browser at once.
    maya.client.setLocalHold(true);
    assert.equal(maya.engine.muted, true, "local hold silences Maya at once");
    const pressAt = world.callerHears().length;
    const holdRoute = world.route("agt_maya", "POST", `/api/calls/${callId}`, {
      action: "hold",
    });
    for (let i = 0; i < 3; i++) {
      maya.engine.onMedia(staffMarker, i, Date.now() >>> 0);
    }
    const res = await holdRoute;
    assert.equal(res.status, 200, await res.clone().text());
    await world.pump();
    assert.equal(call().state, "held", "one save says held");
    assert.equal(call().control_state.hold, "confirmed");
    assert.equal(room().hold, true, "relay holds the caller");
    assert.deepEqual([...room().talk], [], "Maya leaves talk while held");
    assert.ok(room().stats.holdFramesSent > 0, "relay sends hold music frames");
    await new Promise((r) => setTimeout(r, 80));

    const holdFrames = new Set();
    for (let i = 0; i < 80; i++) holdFrames.add(makeHoldFrame(i).toString("hex"));
    const betweenPressAndMusic = world.callerHears().slice(pressAt);
    assert.ok(
      betweenPressAndMusic.some((f) => holdFrames.has(f.toString("hex"))),
      "caller leg gets real hold music frames",
    );
    assert.equal(
      betweenPressAndMusic.some((f) => Buffer.compare(f, boosted) === 0),
      false,
      "staff voice never reaches the caller between the press and the music",
    );

    const heldAt = world.callerHears().length;
    for (let i = 0; i < 3; i++) {
      maya.engine.onMedia(staffMarker, i, Date.now() >>> 0);
    }
    await world.pump();
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(
      world.callerHears().slice(heldAt).some((f) => Buffer.compare(f, boosted) === 0),
      false,
      "staff voice never reaches the caller while held",
    );
    const vBefore = room().v;
    await world.pump();
    assert.equal(room().v, vBefore, "duplicate saved row leaves the room version alone");

    const resume = await world.route("agt_maya", "POST", `/api/calls/${callId}`, {
      action: "unhold",
    });
    assert.equal(resume.status, 200, await resume.clone().text());
    await world.pump();
    assert.equal(call().state, "bridged", "Resume saved bridged in one save");
    assert.equal(room().hold, false, "relay releases hold");
    assert.deepEqual([...room().talk], ["agt_maya"]);
    await new Promise((r) => setTimeout(r, 60));
    const afterResume = world.callerHears().length;
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(
      world.callerHears().slice(afterResume).some((f) => holdFrames.has(f.toString("hex"))),
      false,
      "music stops after Resume",
    );

    maya.client.setLocalHold(false);
    assert.equal(maya.engine.muted, false, "microphone works again");
    assert.equal(maya.engine.playing, true, "speaker works again");
    const callerAt = world.callerHears().length;
    for (let i = 0; i < 3; i++) {
      maya.engine.onMedia(staffMarker, i, Date.now() >>> 0);
    }
    await world.pump();
    await new Promise((r) => setTimeout(r, 40));
    assert.ok(
      world.callerHears().slice(callerAt).some((f) => Buffer.compare(f, boosted) === 0),
      "caller hears Maya after Resume",
    );
    const mayaAt = world.hears("agt_maya").length;
    await world.callerSpeaks(60);
    await world.pump();
    await new Promise((r) => setTimeout(r, 40));
    assert.ok(world.hears("agt_maya").length > mayaAt, "Maya hears the caller after Resume");
  } finally {
    await world.close();
  }
});
