import test from "node:test";
import assert from "node:assert/strict";

process.env.CC_LOCAL_DB_PATH = ":memory:";
for (const key of ["TELNYX_API_KEY", "TELNYX_PUBLIC_KEY", "SOFTPHONE"]) {
  delete process.env[key];
}

const { MemoryStore } = await import("../lib/center/store.mjs");
const { seedCallRecords } = await import("../lib/center/calls.mjs");
const { openApp, closeApp } = await import("../lib/center/app.mjs");
const { POST: relayEventsPOST } = await import(
  "../app/api/softphone/relay-events/route.js"
);
const { handleSoftphoneRelayEvent } = await import("../lib/center/webhooks.mjs");
const { signRelayRequest } = await import("../lib/softphone.mjs");
const { withViewer } = await import("../lib/viewer.mjs");
const { signedInUser } = await import("./helpers/person.mjs");

const RELAY_SECRET = "relay-events-route-test-secret";
const ENV_KEYS = ["SOFTPHONE_RELAY_URL", "SOFTPHONE_RELAY_SECRET"];

function enableRelayEnv(t) {
  const saved = {};
  for (const key of ENV_KEYS) {
    saved[key] = process.env[key];
    delete process.env[key];
  }
  process.env.SOFTPHONE_RELAY_URL = "ws://127.0.0.1:9/relay";
  process.env.SOFTPHONE_RELAY_SECRET = RELAY_SECRET;
  t.after(() => {
    for (const key of ENV_KEYS) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
  });
}

function signedRelayRequest(event) {
  const rawBody = JSON.stringify(event);
  const timestamp = String(Math.floor(Date.now() / 1000));
  return {
    rawBody,
    timestamp,
    signature: signRelayRequest({ secret: RELAY_SECRET, timestamp, rawBody })[
      "x-cc-sig"
    ],
  };
}

function signedRouteRequest(event) {
  const signed = signedRelayRequest(event);
  return new Request("http://127.0.0.1:3100/api/softphone/relay-events", {
    method: "POST",
    headers: {
      host: "127.0.0.1:3100",
      "content-type": "application/json",
      "x-cc-ts": signed.timestamp,
      "x-cc-sig": signed.signature,
    },
    body: signed.rawBody,
  });
}

test("relay events route: every relay event reaches Center as relay.event with its fields", async (t) => {
  enableRelayEnv(t);
  const at = 1_797_000_000_000;
  const room = "call_jordan_alvarez";
  const fixtures = [
    {
      body: { id: "evt-conn-1", room, event: "telnyx_connected", user: null, at },
    },
    {
      body: { id: "evt-lost-1", room, event: "telnyx_lost", user: null, at },
      fields: { at },
    },
    {
      body: {
        id: "evt-staff-on-1",
        room,
        event: "staff_connected",
        user: "agt_maya",
        at,
        socket: "socket-maya-1",
      },
      fields: { at, socket: "socket-maya-1" },
    },
    {
      body: {
        id: "evt-staff-off-1",
        room,
        event: "staff_lost",
        user: "agt_maya",
        at,
        socket: "socket-maya-1",
      },
      fields: { at, socket: "socket-maya-1" },
    },
    {
      body: {
        id: "evt-user-live-1",
        room,
        event: "user_live",
        user: "agt_maya",
        at,
        v: 12,
        type: "not-relay",
        callId: "wrong-call",
      },
      fields: { at, v: 12 },
    },
    {
      body: {
        id: "evt-confirm-timeout-1",
        room,
        event: "confirm_timeout",
        user: "agt_luis",
        at,
        v: 13,
      },
      fields: { at, v: 13 },
    },
    {
      body: {
        id: "evt-outside-1",
        room,
        event: "outside_sound",
        user: "@outside",
        at,
      },
      fields: { at },
    },
    {
      body: {
        id: "evt-say-done-1",
        room,
        event: "say_done",
        user: null,
        at,
        say_id: "offer-1",
        reason: "answer",
        clips: ["offer-1", "confirm-1"],
      },
      fields: {
        at,
        say_id: "offer-1",
        reason: "answer",
        clips: ["offer-1", "confirm-1"],
      },
    },
    {
      body: {
        id: "evt-dtmf-1",
        room,
        event: "dtmf",
        user: null,
        at,
        digit: "1",
      },
      fields: { at, digit: "1" },
    },
  ];

  const received = [];
  const app = await openApp({
    store: new MemoryStore({
      records: seedCallRecords({
        settings: {
          autoRing: true,
          softphone: true,
          mode: "demo",
          connectionId: "conn_test",
          fromNumber: "+12025550111",
        },
      }),
      version: 1,
    }),
    start: false,
    plans: {
      "relay.event": (state, event) => {
        received.push(event);
        return {
          changes: { [`probe:${event.id}`]: { event } },
          commands: [],
          result: { ok: true, seen: event.id },
        };
      },
    },
  });
  try {
    for (const { body, fields = { at } } of fixtures) {
      const res = await relayEventsPOST(signedRouteRequest(body));
      assert.equal(res.status, 200);
      assert.deepEqual(await res.json(), { ok: true, duplicate: false });
      const eventId = `relay:${body.id}`;
      const expected = {
        ...fields,
        type: "relay.event",
        id: eventId,
        callId: room,
        event: body.event,
        user: body.user,
      };
      assert.deepEqual(received.at(-1), expected, body.event);
      assert.equal("room" in received.at(-1), false, body.event);
      const records = app.center.read();
      assert.deepEqual(records[`probe:${eventId}`], { event: expected }, body.event);
      assert.deepEqual(
        records[`dedupe:${eventId}`].result,
        { ok: true, seen: eventId },
        body.event,
      );
    }
    assert.equal(received.length, fixtures.length);

    const duplicate = await relayEventsPOST(signedRouteRequest(fixtures[0].body));
    assert.equal(duplicate.status, 200);
    assert.deepEqual(await duplicate.json(), { ok: true, duplicate: true });
    assert.equal(received.length, fixtures.length);
  } finally {
    await closeApp();
  }
});

test("relay events route: staff_connected for the offered target connects a talk-first transfer", async (t) => {
  enableRelayEnv(t);
  const now = Date.now();
  const iso = (ms) => new Date(ms).toISOString();
  const room = "call_jordan_transfer";
  const maya = "agt_maya";
  const luis = "agt_luis";
  const records = seedCallRecords({
    settings: {
      autoRing: true,
      softphone: true,
      mode: "demo",
      connectionId: "conn_test",
      fromNumber: "+12025550111",
    },
  });
  records[`call:${room}`] = {
    id: room,
    state: "bridged",
    direction: "inbound",
    agent_id: maya,
    queue_id: "q_intake",
    caller_label: "Jordan Alvarez",
    caller_number: "+14155550181",
    connected_at: iso(now - 5000),
    created_at: iso(now - 5000),
    queue_entered_at: iso(now - 5000),
    disposition: null,
    transfer: null,
    joining: null,
    parts: [],
  };
  for (const id of [maya, luis]) {
    records[`presence:${id}`] = {
      tab: "t1",
      ready: true,
      mic: "granted",
      last_seen_ms: now,
      updated_at: iso(now),
    };
  }
  const app = await openApp({
    store: new MemoryStore({ records, version: 1 }),
    start: false,
  });
  try {
    const mayaSession = await signedInUser({
      username: "relay.maya",
      role: "admin",
      staffId: maya,
    });
    const luisSession = await signedInUser({
      username: "relay.luis",
      role: "admin",
      staffId: luis,
    });
    const started = await app.submit(withViewer(mayaSession.viewer, {
      type: "transfer.start",
      callId: room,
      agentId: maya,
      kind: "talk_first",
      target: { kind: "agent", id: luis, label: "Luis Ortega" },
    }));
    assert.equal(started.result.ok, true);
    const transferId = app.callRecord(room).transfer.id;
    const answered = await app.submit(withViewer(luisSession.viewer, {
      type: "transfer.answer",
      callId: room,
      agentId: luis,
      transferId,
      socketConnected: false,
    }));
    assert.equal(answered.result.ok, true);
    assert.equal(app.callRecord(room).transfer.state, "accepting");

    const connected = {
      id: "evt-target-connected-1",
      room,
      event: "staff_connected",
      user: luis,
      at: now + 1000,
    };
    const res = await relayEventsPOST(signedRouteRequest(connected));
    assert.equal(res.status, 200);
    const call = app.callRecord(room);
    assert.equal(call.transfer.state, "consulting");
    assert.equal(call.state, "transferring");
    const controls = Object.values(app.center.read())
      .filter((row) => row?.kind === "relay_control" && row.callId === room)
      .sort((a, b) => a.seq - b.seq);
    const body = controls.at(-1)?.body;
    assert.ok(body, "a relay control body was saved for consulting");
    assert.deepEqual(body.consult, [maya, luis]);
    assert.equal(body.hold, true);
    assert.deepEqual(body.talk, []);
  } finally {
    await closeApp();
  }
});

test("relay webhook: a Center failure is logged with its code and no names or numbers", async (t) => {
  enableRelayEnv(t);
  const event = {
    id: "evt-center-error",
    room: "call +12025550199",
    event: "staff_connected",
    user: "Jordan Alvarez",
    at: Date.now(),
    socket: "socket-maya-1",
  };
  const failure = Object.assign(
    new Error("save failed for Jordan Alvarez +12025550199"),
    { code: "CENTER_SAVE_FAILED", status: 500 },
  );
  const center = {
    async submit() {
      throw failure;
    },
  };
  const logs = [];
  const originalError = console.error;
  console.error = (line) => {
    logs.push(String(line));
  };
  try {
    await assert.rejects(
      () => handleSoftphoneRelayEvent(center, signedRelayRequest(event)),
      (error) => error === failure,
    );
  } finally {
    console.error = originalError;
  }
  assert.equal(logs.length, 1);
  const entry = JSON.parse(logs[0]);
  assert.deepEqual(Object.keys(entry).sort(), ["code", "level", "msg", "ts"]);
  assert.equal(entry.msg, "softphone_relay_event_failed");
  assert.equal(entry.code, "CENTER_SAVE_FAILED");
  assert.equal(logs[0].includes("Jordan"), false);
  assert.equal(logs[0].includes("12025550199"), false);
  assert.equal(logs[0].includes(RELAY_SECRET), false);
});
