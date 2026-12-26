import test from "node:test";
import assert from "node:assert/strict";
import { createFakeTelnyxServer } from "../tools/fake-telnyx/server.mjs";
import { seedCallRecords } from "../lib/center/calls.mjs";
import { MemoryStore } from "../lib/center/store.mjs";
import { openApp, closeApp } from "../lib/center/app.mjs";
import { mapWebhook } from "../lib/center/webhooks.mjs";
import { withViewer } from "../lib/viewer.mjs";
import { PAGE_VERSION_HEADER, pageVersion } from "../lib/page-version.mjs";
import { signedInUser } from "./helpers/person.mjs";
import { GET as stateGET } from "../app/api/state/route.js";
import { POST as callsPOST } from "../app/api/calls/route.js";
import { POST as callPOST } from "../app/api/calls/[id]/route.js";

process.env.CC_LOCAL_DB_PATH = ":memory:";
delete process.env.CC_OPERATOR_PASSWORD;
const ENV_KEYS = [
  "TELNYX_API_KEY",
  "TELNYX_PUBLIC_KEY",
  "TELNYX_CONNECTION_ID",
  "TELNYX_FROM_NUMBER",
  "TELNYX_API_BASE_URL",
  "APP_PUBLIC_URL",
  "SOFTPHONE_RELAY_URL",
  "SOFTPHONE_RELAY_SECRET",
  "SOFTPHONE",
];
const savedEnv = {};
for (const key of ENV_KEYS) {
  savedEnv[key] = process.env[key];
  delete process.env[key];
}

const SERVICE = "+12028675300";
const STAFF_PHONE = "+12127654321";
const CALLER = "+12028675309";
const ROLES = ["agent", "supervisor", "admin"];

function req(path, { method = "GET", cookie, body } = {}) {
  const headers = {
    host: "127.0.0.1:3100",
    "content-type": "application/json",
    [PAGE_VERSION_HEADER]: pageVersion(),
  };
  if (cookie) headers.cookie = cookie;
  return new Request(`http://127.0.0.1:3100${path}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

function callReq(id, cookie, body) {
  return callPOST(req(`/api/calls/${id}`, { method: "POST", cookie, body }), {
    params: Promise.resolve({ id }),
  });
}

async function pump(app, fake) {
  for (let index = 0; index < 80; index += 1) {
    const events = fake.drainWebhooks();
    for (const raw of events) {
      const mapped = mapWebhook(raw, app.center);
      if (mapped) await app.center.submit({ ...mapped, internal: true });
    }
    const now = Date.now();
    const result = await app.sender.runOnce(now);
    if (events.length === 0 && result.rows === 0 && fake.webhooks.length === 0) {
      return;
    }
  }
  throw new Error("pump did not settle");
}

function liveSeed() {
  const settings = {
    autoRing: false,
    softphone: false,
    mode: "live",
    connectionId: "conn_fake_qa_0001",
    fromNumber: SERVICE,
    requireAcceptance: false,
  };
  const records = seedCallRecords({ settings });
  for (const key of Object.keys(records)) {
    if (key.startsWith("agent:") && records[key]?.id !== "agt_maya") {
      records[key] = { ...records[key], status: "Away" };
    }
  }
  return records;
}

async function offerCall(app, fake) {
  const inbound = fake.simulateInboundCall({ from: CALLER, to: SERVICE });
  await pump(app, fake);
  const ivr = Object.keys(app.center.read()).find(
    (item) => item.startsWith("call:") && app.center.read()[item]?.state === "ivr",
  );
  assert.ok(ivr, "inbound call reached the IVR");
  fake.pressDigits(inbound.call_control_id, "1");
  await pump(app, fake);
  const records = app.center.read();
  const key = Object.keys(records).find(
    (item) =>
      item.startsWith("call:") &&
      records[item]?.caller_number === CALLER &&
      records[item]?.offered_agent_id === "agt_maya",
  );
  assert.ok(key, "call is offered to agt_maya");
  return { callId: key.slice("call:".length), callerControlId: inbound.call_control_id };
}

async function liveBridgedCall(t, role) {
  await closeApp();
  const fake = await createFakeTelnyxServer();
  t.after(() => fake.close());
  process.env.TELNYX_API_KEY = "test-key";
  process.env.TELNYX_API_BASE_URL = fake.url;
  process.env.APP_PUBLIC_URL = "https://app.example.test";
  process.env.SOFTPHONE_RELAY_URL = "https://relay.example.test";
  process.env.SOFTPHONE_RELAY_SECRET = "test-relay-secret";
  process.env.SOFTPHONE = "0";
  const store = new MemoryStore({ records: liveSeed() });
  const app = await openApp({ store, clock: () => Date.now(), start: false });
  t.after(() => closeApp());
  const signed = await signedInUser({
    username: `live.${role}`,
    displayName: `Live ${role}`,
    role,
    staffId: "agt_maya",
  });
  await app.submit(
    withViewer(signed.viewer, {
      type: "call.setAgentEndpoint",
      agentId: "agt_maya",
      endpointType: "pstn",
      endpointValue: STAFF_PHONE,
    }),
  );
  return { app, fake, signed };
}

for (const role of ROLES) {
  test(`signed-in ${role} can answer an offered live call and press every live call button`, async (t) => {
    const { app, fake, signed } = await liveBridgedCall(t, role);

    // The role's state reports live readiness while keeping agent settings redacted.
    const stateRes = await stateGET(req("/api/state", { cookie: signed.cookie }));
    assert.equal(stateRes.status, 200);
    const state = await stateRes.json();
    assert.equal(state.liveReady, true, `${role} sees liveReady`);
    if (role === "agent") {
      assert.equal(state.snapshot.settings.connectionId, undefined);
      assert.equal(state.snapshot.settings.fromNumber, undefined);
    }

    // Offered call: Decline, then a fresh offer for Answer.
    const first = await offerCall(app, fake);
    const declined = await callsPOST(
      req("/api/calls", {
        method: "POST",
        cookie: signed.cookie,
        body: { action: "decline", agentId: "agt_maya", callId: first.callId },
      }),
    );
    assert.equal(declined.status, 200, await declined.text());
    await pump(app, fake);
    assert.equal(app.center.read()[`call:${first.callId}`].offered_agent_id, null);
    fake.simulateHangup(first.callerControlId);
    await pump(app, fake);
    assert.equal(app.center.read()[`call:${first.callId}`], undefined);
    const firstHistory = await app.historyStore.read([first.callId]);
    assert.equal(firstHistory[0]?.call?.failure_reason, "normal_clearing");

    const { callId } = await offerCall(app, fake);
    const answered = await callsPOST(
      req("/api/calls", {
        method: "POST",
        cookie: signed.cookie,
        body: { action: "answer", agentId: "agt_maya", callId },
      }),
    );
    assert.equal(answered.status, 200, await answered.text());
    await pump(app, fake);
    assert.equal(app.center.read()[`call:${callId}`].state, "agent_ringing");

    const agentLeg = [...fake.calls.values()]
      .filter((call) => call.to === STAFF_PHONE && call.direction === "outgoing")
      .at(-1);
    assert.ok(agentLeg, "staff phone was dialed");
    fake.simulateAnswer(agentLeg.call_control_id, { machineDetectionResult: null });
    await pump(app, fake);
    assert.equal(app.center.read()[`call:${callId}`].state, "bridged");

    // Live call controls, in button order: Mute, Hold, Keypad, Transfer, Hang up.
    const mute = await callReq(callId, signed.cookie, { action: "mute" });
    assert.equal(mute.status, 200, await mute.text());
    await pump(app, fake);
    const unmute = await callReq(callId, signed.cookie, { action: "unmute" });
    assert.equal(unmute.status, 200, await unmute.text());
    await pump(app, fake);

    const hold = await callReq(callId, signed.cookie, { action: "hold" });
    assert.equal(hold.status, 200, await hold.text());
    await pump(app, fake);
    assert.equal(app.center.read()[`call:${callId}`].state, "held");
    const unhold = await callReq(callId, signed.cookie, { action: "unhold" });
    assert.equal(unhold.status, 200, await unhold.text());
    await pump(app, fake);
    assert.equal(app.center.read()[`call:${callId}`].state, "bridged");

    const dtmf = await callReq(callId, signed.cookie, { action: "dtmf", digits: "3" });
    assert.equal(dtmf.status, 200, await dtmf.text());
    await pump(app, fake);

    const transfer = await callReq(callId, signed.cookie, {
      action: "start",
      kind: "send_straight",
      target: { kind: "outside", number: "+14153121234" },
    });
    assert.equal(transfer.status, 200, await transfer.text());
    await pump(app, fake);
    const transferId = app.center.read()[`call:${callId}`].transfer?.id;
    assert.ok(transferId, "transfer started");
    const cancel = await callReq(callId, signed.cookie, { action: "cancel", transferId });
    assert.equal(cancel.status, 200, await cancel.text());
    await pump(app, fake);

    const hangup = await callReq(callId, signed.cookie, { action: "hangup" });
    assert.equal(hangup.status, 200, await hangup.text());
    await pump(app, fake);
    const endedTransferCall = app.center.read()[`call:${callId}`];
    assert.equal(endedTransferCall.state, "ended");
    assert.equal(
      endedTransferCall.parts.every((part) => part.ended_at && !part.outcome),
      true,
      "hangup closes the open transfer part and opens wrap-up",
    );

    // Transfer wrap-up: save the outcome on the closed part.
    const partId = endedTransferCall.parts[0].id;
    const save = await callReq(callId, signed.cookie, {
      action: "saveOutcome",
      partId,
      outcome: "Resolved",
    });
    assert.equal(save.status, 200, await save.text());
    await pump(app, fake);
    const finished = await app.historyStore.read([callId]);
    assert.equal(finished[0]?.call?.disposition, "Resolved", "transfer call finished");

    // A plain live call presses Hang up and the phone bar's Finish wrap-up.
    const plain = await offerCall(app, fake);
    const plainAnswer = await callsPOST(
      req("/api/calls", {
        method: "POST",
        cookie: signed.cookie,
        body: { action: "answer", agentId: "agt_maya", callId: plain.callId },
      }),
    );
    assert.equal(plainAnswer.status, 200, await plainAnswer.text());
    await pump(app, fake);
    const plainLeg = [...fake.calls.values()]
      .filter((call) => call.to === STAFF_PHONE && call.direction === "outgoing")
      .at(-1);
    assert.ok(plainLeg, "staff phone was dialed for the plain call");
    fake.simulateAnswer(plainLeg.call_control_id, { machineDetectionResult: null });
    await pump(app, fake);
    assert.equal(app.center.read()[`call:${plain.callId}`].state, "bridged");
    const plainHangup = await callReq(plain.callId, signed.cookie, { action: "hangup" });
    assert.equal(plainHangup.status, 200, await plainHangup.text());
    await pump(app, fake);
    assert.equal(app.center.read()[`call:${plain.callId}`].state, "ended");
    const dispose = await callReq(plain.callId, signed.cookie, {
      action: "dispose",
      disposition: "Resolved",
    });
    assert.equal(dispose.status, 200, await dispose.text());
    await pump(app, fake);
    const plainFinished = await app.historyStore.read([plain.callId]);
    assert.equal(plainFinished[0]?.call?.disposition, "Resolved", "plain call finished");
  });
}

test.after(() => {
  for (const key of ENV_KEYS) {
    if (savedEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedEnv[key];
  }
});
