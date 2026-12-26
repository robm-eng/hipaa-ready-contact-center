import test from "node:test";
import assert from "node:assert/strict";
import { GET as callbacksGET, POST as callbacksPOST } from "../app/api/callbacks/route.js";
import { GET as finishedGET } from "../app/api/calls/finished/route.js";
import { mutate, resetRuntimeForTests } from "./helpers/center-harness.mjs";
import { signedInCookie } from "./helpers/person.mjs";

function post(body, cookie) {
  return callbacksPOST(
    new Request("http://localhost/api/callbacks", {
      method: "POST",
      headers: { "Content-Type": "application/json", ...(cookie ? { cookie } : {}) },
      body: JSON.stringify(body),
    }),
  );
}

function get(url, cookie) {
  return new Request(url, { headers: cookie ? { cookie } : {} });
}

test("callbacks API creates, starts, and cancels callbacks and offers callbacks for queued callers", async () => {
  await resetRuntimeForTests();
  const cookie = await signedInCookie({
    username: "callbacks.api.admin",
    role: "admin",
    staffId: "agt_maya",
  });

  const createdResponse = await post({
    action: "create",
    phone: "+14155550181",
    name: "Jordan Alvarez",
    reason: "Asked for a callback",
  }, cookie);
  assert.equal(createdResponse.status, 200);
  const created = await createdResponse.json();
  const callback = created.snapshot.callbacks[0];
  assert.equal(callback.phone, "+14155550181");
  assert.equal(callback.status, "pending");

  const listedResponse = await callbacksGET(get("http://localhost/api/callbacks", cookie));
  assert.equal(listedResponse.status, 200);
  assert.equal((await listedResponse.json()).callbacks.length, 1);

  const startedResponse = await post({
    action: "start",
    callbackId: callback.id,
    agentId: "agt_maya",
  }, cookie);
  assert.equal(startedResponse.status, 200);
  const started = await startedResponse.json();
  assert.equal(started.snapshot.callbacks[0].status, "calling");
  assert.equal(started.snapshot.calls[0].callback_id, callback.id);

  const secondResponse = await post({
    action: "create",
    phone: "+14155550182",
    name: "Riley Nguyen",
  }, cookie);
  const second = await secondResponse.json();
  const secondCallback = second.snapshot.callbacks.find((item) => item.phone === "+14155550182");
  const cancelledResponse = await post({ action: "cancel", callbackId: secondCallback.id }, cookie);
  assert.equal(cancelledResponse.status, 200);
  const cancelled = await cancelledResponse.json();
  assert.equal(
    cancelled.snapshot.callbacks.some((item) => item.id === secondCallback.id),
    false,
    "closed callbacks leave the live state",
  );
  const finishedAfterCancel = await (
    await finishedGET(get("http://localhost/api/calls/finished", cookie))
  ).json();
  assert.equal(
    finishedAfterCancel.callbacks.find((item) => item.id === secondCallback.id).status,
    "cancelled",
  );
  const listedClosed = await (
    await callbacksGET(get("http://localhost/api/callbacks", cookie))
  ).json();
  assert.equal(
    listedClosed.callbacks.find((item) => item.id === secondCallback.id).status,
    "cancelled",
    "GET callbacks still lists closed callbacks",
  );

  const queued = await mutate((engine) =>
    engine.enqueueInbound({
      queue_id: "q_intake",
      caller_label: "Sam Brooks",
      caller_number: "+14155550183",
      call_control_id: "cust-api-cb",
    }),
  );
  const fromCallResponse = await post({ action: "create_from_call", callId: queued.call.id }, cookie);
  assert.equal(fromCallResponse.status, 400);
  const listedAfterRejected = await (
    await callbacksGET(get("http://localhost/api/callbacks", cookie))
  ).json();
  assert.equal(
    listedAfterRejected.callbacks.some((item) => item.phone === "+14155550183"),
    false,
    "the removed create_from_call action does not create a callback",
  );
  const finishedAfterRejected = await (
    await finishedGET(get("http://localhost/api/calls/finished", cookie))
  ).json();
  assert.equal(
    finishedAfterRejected.calls.some((item) => item.id === queued.call.id),
    false,
    "the queued call stays live and is not ended",
  );

  const badResponse = await post({ action: "create", phone: "555-0100" }, cookie);
  assert.equal(badResponse.status, 400);
  await resetRuntimeForTests();
});
