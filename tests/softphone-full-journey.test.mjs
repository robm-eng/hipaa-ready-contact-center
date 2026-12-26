import test from "node:test";
import assert from "node:assert/strict";
import { openWorld } from "./helpers/full-world.mjs";
import { doorModes } from "./helpers/door.mjs";
import { boostStaffFrame } from "../relay/src/staff-gain.mjs";

for (const mode of doorModes()) {
test(`full journey (${mode} door): caller rings Maya, Maya answers through the route, each hears the other`, async () => {
  const world = await openWorld({ mode });
  try {
    const mayaEnded = [];
    await world.connect("agt_maya", {
      join: false,
      onCallEnded: (info) => mayaEnded.push(info),
    });
    await world.connect("agt_luis", { join: false });
    const callId = await world.callIn();
    const call = () => world.app.center.read()[`call:${callId}`];
    assert.equal(call().state, "agent_ringing", "call rings Maya");
    assert.equal(call().offered_agent_id, "agt_maya");
    assert.equal(call().agent_id, "agt_maya");

    // The workspace joins the room while the call is ringing so Answer opens
    // talk for a staff member the relay already knows.
    await world.join("agt_maya");
    const answered = await world.route("agt_maya", "POST", "/api/calls", {
      action: "answer",
      callId,
    });
    assert.equal(answered.status, 200, await answered.clone().text());
    await world.pump();
    assert.equal(call().state, "bridged", "answer bridges the call");

    await world.attachCaller();
    await world.join("agt_maya");
    await world.pump();

    const mayaBefore = world.hears("agt_maya").length;
    const callerBefore = world.callerHears().length;
    await world.callerSpeaks(60);
    await world.pump();
    await new Promise((r) => setTimeout(r, 30));
    assert.ok(world.hears("agt_maya").length > mayaBefore, "Maya hears the caller");

    const maya = world.clients.agt_maya;
    for (let i = 0; i < 3; i++) {
      const frame = Buffer.alloc(160, 0x55 + i * 7);
      maya.engine.onMedia(frame, i, Date.now() >>> 0);
    }
    await world.pump();
    await new Promise((r) => setTimeout(r, 30));
    assert.ok(world.callerHears().length > callerBefore, "caller hears Maya");

    const room = () => world.core.rooms.get(callId);
    const mayaBrowser = () =>
      [...room().browsers.values()].find((b) => b.user === "agt_maya");

    // Hold and back. Local hold silences Maya's browser at once; the route
    // saves the relay hold body and the real relay holds the caller.
    const heldBefore = world.callerHears().length;
    maya.client.setLocalHold(true);
    assert.equal(maya.engine.muted, true, "local hold silences Maya at once");
    let res = await world.route("agt_maya", "POST", `/api/calls/${callId}`, {
      action: "hold",
    });
    assert.equal(res.status, 200);
    await world.pump();
    assert.equal(call().state, "held", "hold saves through the route");
    assert.equal(call().control_state.hold, "confirmed");
    assert.equal(room().hold, true, "relay holds the caller");
    assert.deepEqual([...room().talk], [], "Maya leaves talk while held");
    assert.equal(world.core.modeFor(room(), "agt_maya"), "hold");
    assert.ok(room().stats.holdFramesSent > 0, "relay sends hold sound");
    assert.ok(
      world.callerHears().length > heldBefore,
      "caller hears hold sound while held",
    );

    res = await world.route("agt_maya", "POST", `/api/calls/${callId}`, {
      action: "unhold",
    });
    assert.equal(res.status, 200);
    await world.pump();
    assert.equal(call().state, "bridged", "unhold bridges the call again");
    assert.equal(call().control_state.hold, "confirmed");
    assert.equal(room().hold, false, "relay releases hold");
    assert.deepEqual([...room().talk], ["agt_maya"], "Maya is back in talk");
    assert.equal(world.core.modeFor(room(), "agt_maya"), "talk");
    maya.client.setLocalHold(false);
    assert.equal(maya.engine.muted, false, "local hold releases");

    // Mute. Route writes the server mute; the browser mutes its mic and tells
    // the relay so Maya's frames stop reaching the caller.
    res = await world.route("agt_maya", "POST", `/api/calls/${callId}`, {
      action: "mute",
    });
    assert.equal(res.status, 200);
    await world.pump();
    assert.equal(call().muted, true);
    assert.equal(call().control_state.mute, "confirmed");
    maya.client.setMuted(true);
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(maya.engine.muted, true, "mute silences Maya's microphone");
    assert.equal(mayaBrowser().muted, true, "relay knows Maya is muted");
    const mutedBefore = world.callerHears().length;
    for (let i = 0; i < 3; i++) {
      maya.engine.onMedia(Buffer.alloc(160, 0x33), i, Date.now() >>> 0);
    }
    await world.pump();
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(
      world.callerHears().length,
      mutedBefore,
      "muted Maya does not reach the caller",
    );

    res = await world.route("agt_maya", "POST", `/api/calls/${callId}`, {
      action: "unmute",
    });
    assert.equal(res.status, 200);
    await world.pump();
    assert.equal(call().muted, false);
    maya.client.setMuted(false);
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(maya.engine.muted, false, "unmute reopens Maya's microphone");
    const unmutedBefore = world.callerHears().length;
    for (let i = 0; i < 3; i++) {
      maya.engine.onMedia(Buffer.alloc(160, 0x44), i, Date.now() >>> 0);
    }
    await world.pump();
    await new Promise((r) => setTimeout(r, 20));
    assert.ok(
      world.callerHears().length > unmutedBefore,
      "unmuted Maya reaches the caller again",
    );

    // Keypad. Tones go to Telnyx on the customer leg, in order.
    res = await world.route("agt_maya", "POST", `/api/calls/${callId}`, {
      action: "dtmf",
      digits: "4",
    });
    assert.equal(res.status, 200);
    await world.pump();
    assert.equal(call().last_dtmf, "4");
    assert.equal(call().control_state.dtmf, "confirmed");
    res = await world.route("agt_maya", "POST", `/api/calls/${callId}`, {
      action: "dtmf",
      digits: "90#",
    });
    assert.equal(res.status, 200);
    await world.pump();
    assert.equal(call().last_dtmf, "90#");
    const customerLeg = Object.values(world.app.center.read()).find(
      (record) =>
        record?.work_item_id === callId && record?.leg_role === "customer",
    );
    const tones = world.fake.requests.filter(
      (item) =>
        item.method === "POST" &&
        item.path ===
          `/v2/calls/${customerLeg.call_control_id}/actions/send_dtmf`,
    );
    assert.deepEqual(
      tones.map((item) => item.body.digits),
      ["4", "90#"],
      "keypad tones reach Telnyx in order",
    );

    // Talk first with Luis. The caller is held while Luis's phone is offered;
    // Maya and Luis then talk privately without reaching the caller.
    res = await world.route("agt_maya", "POST", `/api/calls/${callId}`, {
      action: "start",
      kind: "talk_first",
      target: { kind: "agent", id: "agt_luis", label: "Luis Ortega" },
    });
    assert.equal(res.status, 200, await res.clone().text());
    const transferId = call().transfer?.id;
    assert.ok(transferId, "the transfer has an id");
    await world.pump();
    assert.equal(call().transfer.state, "offering");
    assert.equal(room().hold, true, "caller is held while Luis is offered");
    assert.deepEqual([...room().talk], []);

    res = await world.route("agt_luis", "POST", `/api/calls/${callId}`, {
      action: "answer",
      transferId,
    });
    assert.equal(res.status, 200, await res.clone().text());
    assert.equal(call().transfer.state, "accepting");
    assert.equal(call().transfer.socket_connected, false);
    assert.equal(call().agent_id, "agt_maya");
    await world.join("agt_luis");
    assert.equal(call().transfer.state, "consulting");
    assert.equal(room().hold, true, "caller stays held during private talk");
    assert.deepEqual([...room().consult], ["agt_maya", "agt_luis"]);
    assert.deepEqual([...room().talk], []);

    const luis = world.clients.agt_luis;
    const mayaConsultBase = world.hears("agt_maya").length;
    const luisConsultBase = world.hears("agt_luis").length;
    world.telnyx.clearSent();
    await world.callerSpeaks(40);
    for (let i = 0; i < 2; i++) {
      maya.engine.onMedia(Buffer.alloc(160, 0x61), i, Date.now() >>> 0);
      luis.engine.onMedia(Buffer.alloc(160, 0x62), i, Date.now() >>> 0);
    }
    await world.pump();
    await new Promise((r) => setTimeout(r, 40));
    const mayaConsultHeard = world.hears("agt_maya").slice(mayaConsultBase);
    const luisConsultHeard = world.hears("agt_luis").slice(luisConsultBase);
    const luisStaffFrame = boostStaffFrame(Buffer.alloc(160, 0x62));
    const mayaStaffFrame = boostStaffFrame(Buffer.alloc(160, 0x61));
    assert.ok(
      mayaConsultHeard.length >= 2 &&
        mayaConsultHeard.every((frame) => frame.equals(luisStaffFrame)),
      "Maya hears Luis only during private talk",
    );
    assert.ok(
      luisConsultHeard.length >= 2 &&
        luisConsultHeard.every((frame) => frame.equals(mayaStaffFrame)),
      "Luis hears Maya only during private talk",
    );
    const callerConsultHeard = world.callerHears();
    assert.ok(callerConsultHeard.length > 0, "caller still hears hold sound");
    assert.ok(
      callerConsultHeard.every(
        (frame) =>
          !frame.equals(Buffer.alloc(160, 0x61)) &&
          !frame.equals(Buffer.alloc(160, 0x62)) &&
          !frame.equals(mayaStaffFrame) &&
          !frame.equals(luisStaffFrame),
      ),
      "caller hears neither Maya nor Luis during private talk",
    );

    // Hand over. Luis sees the live gate, confirms, and Maya leaves while
    // Luis hears and is heard by the caller.
    const luisSnapshots = [];
    const unsubscribeLuis = luis.client.subscribe((snapshot) =>
      luisSnapshots.push(snapshot),
    );
    res = await world.route("agt_maya", "POST", `/api/calls/${callId}`, {
      action: "sendNow",
      transferId,
    });
    assert.equal(res.status, 200, await res.clone().text());
    await world.pump();
    assert.equal(call().transfer, null, "handover clears the transfer");
    assert.equal(call().state, "bridged");
    assert.equal(call().agent_id, "agt_luis");
    const mayaPart = call().parts.find((part) => part.agent_id === "agt_maya");
    const luisPart = call().parts.find((part) => part.agent_id === "agt_luis");
    assert.ok(mayaPart && luisPart, "both staff parts exist");
    assert.ok(mayaPart.ended_at, "Maya's part ended at handover");
    assert.equal(mayaPart.end_reason, "handed_off");
    assert.equal(mayaPart.preset, "Passed to Luis Ortega");
    assert.equal(luisPart.ended_at, null, "Luis's part stays open");
    assert.equal(luisPart.role, "owner");
    assert.deepEqual(call().pending_byes, [{ user: "agt_maya", reason: "left" }]);
    assert.deepEqual([...room().talk], ["agt_luis"]);
    assert.equal(room().hold, false);
    assert.equal(room().gate.size, 0);
    assert.ok(
      luisSnapshots.some(
        (snapshot) =>
          snapshot.status === "live" &&
          snapshot.screenState === "live" &&
          snapshot.screenMessage === "You are live with the caller" &&
          snapshot.gateMessage === "You are live with the caller" &&
          snapshot.gateActive === true &&
          snapshot.relayState.gate === true,
      ),
      "Luis's screen said he is live with the caller",
    );
    unsubscribeLuis();

    const mayaHandoverBase = world.hears("agt_maya").length;
    const luisHandoverBase = world.hears("agt_luis").length;
    world.telnyx.clearSent();
    for (let i = 0; i < 3; i++) {
      luis.engine.onMedia(Buffer.alloc(160, 0x63), i, Date.now() >>> 0);
    }
    await world.pump();
    await new Promise((r) => setTimeout(r, 20));
    const callerHandoverHeard = world.callerHears();
    const handoverStaffFrame = boostStaffFrame(Buffer.alloc(160, 0x63));
    assert.ok(
      callerHandoverHeard.length >= 3 &&
        callerHandoverHeard.some((frame) => frame.equals(handoverStaffFrame)),
      "caller hears Luis after handover",
    );
    assert.ok(
      callerHandoverHeard.every((frame) => frame.equals(handoverStaffFrame)),
      "caller hears Luis only after handover",
    );
    await world.callerSpeaks(60);
    await world.pump();
    await new Promise((r) => setTimeout(r, 30));
    assert.ok(
      world.hears("agt_luis").length > luisHandoverBase,
      "Luis hears the caller after handover",
    );
    assert.equal(
      world.hears("agt_maya").length,
      mayaHandoverBase,
      "Maya hears nothing more after handover",
    );

    // The caller hangs up. The next relay control carries Maya's bye, closes
    // her socket with 4000, and ends the call for everyone.
    const mayaSocket = world.sockets.find(
      (socket) => socket.user === "agt_maya" && socket.readyState === 1,
    );
    assert.ok(mayaSocket, "Maya still has an open browser socket before the bye");
    await world.hangUpCaller();
    await world.pump();
    assert.equal(call().state, "ended");
    assert.equal(call().pending_byes, undefined);
    assert.ok(call().parts.every((part) => part.ended_at != null), "all parts ended");
    assert.equal(call().parts.find((p) => p.agent_id === "agt_luis").end_reason, "call_ended");
    assert.equal(mayaSocket.readyState, 3);
    assert.deepEqual(mayaEnded, [{ reason: "left" }], "Maya's phone heard the bye");
    const mayaState = maya.client.getState();
    assert.equal(mayaState.lastClose?.reason, "left");
    assert.equal(mayaState.lastClose?.code, 4000);
    assert.equal(world.core.rooms.get(callId).ended, true, "relay control ended the room");

    // Both staff record their outcomes; the call then moves to history.
    res = await world.route("agt_maya", "POST", `/api/calls/${callId}`, {
      action: "saveOutcome",
      partId: mayaPart.id,
      outcome: "Resolved",
    });
    assert.equal(res.status, 200, await res.clone().text());
    await world.pump();
    res = await world.route("agt_luis", "POST", `/api/calls/${callId}`, {
      action: "saveOutcome",
      partId: luisPart.id,
      outcome: "Follow-up booked",
    });
    assert.equal(res.status, 200, await res.clone().text());
    await world.pump();
    assert.equal(world.app.center.read()[`call:${callId}`], undefined);
    const history = await world.app.historyStore.readAll();
    const finished = history.find((entry) => entry.id === callId);
    assert.ok(finished, "the finished call is stored in history");
    assert.equal(finished.call.state, "ended");
    assert.equal(finished.call.disposition, "Follow-up booked");
    assert.equal(finished.call.agent_id, "agt_luis");
    assert.equal(
      finished.call.parts.find((part) => part.agent_id === "agt_maya").outcome,
      "Resolved",
    );
    assert.equal(
      finished.call.parts.find((part) => part.agent_id === "agt_luis").outcome,
      "Follow-up booked",
    );
    assert.equal(finished.legs.every((leg) => leg.state === "ended"), true);
    const after = world.app.center.read();
    assert.equal(after["agent:agt_maya"].status, "Available");
    assert.equal(after["agent:agt_luis"].status, "Available");
  } finally {
    await world.close();
  }
});
}
