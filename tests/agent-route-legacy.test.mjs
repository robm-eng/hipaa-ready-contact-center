// The legacy shared-password operator is an admin not linked to a staff
// member. Press routes must still act on the agentId in the body (the
// rehearsal and old desktop use it); pressRoute needs spec.agentId for that.
import test from "node:test";
import assert from "node:assert/strict";

process.env.CC_LOCAL_DB_PATH = ":memory:";
delete process.env.TELNYX_API_KEY;
delete process.env.TELNYX_PUBLIC_KEY;
delete process.env.CC_PERSON_LOGIN;
delete process.env.CC_SESSION_SECRET;
delete process.env.COPY_OF_LIVE;

const { createCallEngine } = await import("../lib/call-engine.mjs");
const { captureEngineRecords } = await import("../lib/center/calls.mjs");
const { MemoryStore } = await import("../lib/center/store.mjs");
const { openApp, closeApp } = await import("../lib/center/app.mjs");
const { POST: agentPOST } = await import("../app/api/agent/route.js");
const { POST: callbackPOST } = await import("../app/api/callbacks/route.js");
const { POST: callPOST } = await import("../app/api/calls/[id]/route.js");
const { createSessionToken } = await import("../lib/operator-gate.mjs");

const PASSWORD = "legacy-route-secret";
const COOKIE = `cc_operator_session=${encodeURIComponent(createSessionToken(PASSWORD))}`;

function post(url, body) {
  return new Request(url, {
    method: "POST",
    headers: { host: "127.0.0.1:3100", "content-type": "application/json", cookie: COOKIE },
    body: JSON.stringify(body),
  });
}

async function withApp(records, fn) {
  const previous = process.env.CC_OPERATOR_PASSWORD;
  process.env.CC_OPERATOR_PASSWORD = PASSWORD;
  const app = await openApp({
    store: new MemoryStore({ records, version: 1 }),
    clock: () => Date.UTC(2026, 11, 24, 12, 0, 0),
    start: false,
  });
  try {
    return await fn(app);
  } finally {
    if (previous === undefined) delete process.env.CC_OPERATOR_PASSWORD;
    else process.env.CC_OPERATOR_PASSWORD = previous;
    await closeApp();
  }
}

test("legacy operator can change another agent's status and endpoint via body.agentId", async () => {
  const engine = createCallEngine({
    settings: { autoRing: false, softphone: false, mode: "demo" },
  });
  const records = captureEngineRecords(engine);
  await withApp(records, async () => {
    const response = await agentPOST(
      post("http://127.0.0.1:3100/api/agent", { agentId: "agt_luis", status: "Away" }),
    );
    const body = await response.json();
    assert.equal(response.status, 200, JSON.stringify(body).slice(0, 200));
    assert.equal(body.snapshot.agents.find((a) => a.id === "agt_luis").status, "Away");

    const endpoint = await agentPOST(
      post("http://127.0.0.1:3100/api/agent", {
        agentId: "agt_maya",
        endpointType: "pstn",
        endpointValue: "+12127654321",
      }),
    );
    assert.equal(endpoint.status, 200, JSON.stringify(await endpoint.json()).slice(0, 200));
  });
});

test("legacy operator can claim a callback via body.agentId", async () => {
  const engine = createCallEngine({
    settings: { autoRing: false, softphone: false, mode: "demo" },
  });
  const records = captureEngineRecords(engine);
  await withApp(records, async (app) => {
    const created = await callbackPOST(
      post("http://127.0.0.1:3100/api/callbacks", {
        action: "create",
        phone: "+13125550199",
        name: "Legacy Callback",
        reason: "route test",
      }),
    );
    const createdBody = await created.json();
    assert.equal(created.status, 200, JSON.stringify(createdBody).slice(0, 200));
    const callbackId = (await app.ask("callbacks", {})).find((c) => c.name === "Legacy Callback")?.id;
    assert.ok(callbackId, "callback was created");
    const claimed = await callbackPOST(
      post("http://127.0.0.1:3100/api/callbacks", {
        action: "claim",
        callbackId,
        agentId: "agt_maya",
      }),
    );
    const claimedBody = await claimed.json();
    assert.equal(claimed.status, 200, JSON.stringify(claimedBody).slice(0, 200));
    const stored = (await app.ask("callbacks", {})).find((c) => c.id === callbackId);
    assert.notEqual(stored?.status, "pending");
  });
});

test("legacy operator can hold a bridged call via body.agentId", async () => {
  const engine = createCallEngine({
    settings: { autoRing: false, softphone: false, mode: "demo" },
  });
  const queued = engine.enqueueInbound({
    queue_id: "q_intake",
    caller_number: "+14155550181",
    caller_label: "Jordan Alvarez",
    call_control_id: "cc-legacy-route-1",
  });
  const callId = queued.call.id;
  engine.answerQueued("agt_maya", callId);
  engine.attachControlId(callId, "agent", "agent-cc-legacy-route-1");
  engine.onAgentAnswered(callId, "agent-cc-legacy-route-1");
  engine.onBridged(callId);
  const records = captureEngineRecords(engine);
  await withApp(records, async () => {
    const held = await callPOST(
      post(`http://127.0.0.1:3100/api/calls/${callId}`, { action: "hold", agentId: "agt_maya" }),
      { params: Promise.resolve({ id: callId }) },
    );
    const heldBody = await held.json();
    assert.equal(held.status, 200, JSON.stringify(heldBody).slice(0, 200));
  });
});
