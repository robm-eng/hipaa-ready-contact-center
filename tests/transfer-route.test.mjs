import test from "node:test";
import assert from "node:assert/strict";

process.env.CC_LOCAL_DB_PATH = ":memory:";
delete process.env.CC_OPERATOR_PASSWORD;
for (const key of [
  "TELNYX_API_KEY",
  "TELNYX_PUBLIC_KEY",
  "TELNYX_CONNECTION_ID",
  "TELNYX_FROM_NUMBER",
]) {
  delete process.env[key];
}

const { sql } = await import("../lib/db.mjs");
const { signedInUser } = await import("./helpers/person.mjs");
const { seedCallRecords } = await import("../lib/center/calls.mjs");
const { MemoryStore } = await import("../lib/center/store.mjs");
const { openApp, closeApp } = await import("../lib/center/app.mjs");
const { POST: callPOST } = await import("../app/api/calls/[id]/route.js");
const { handoverPending } = await import("../lib/transfers.mjs");
const { buildRecord } = await import("../components/transfers/record.mjs");
const { errorText } = await import("../components/transfers/events.mjs");
const { TRANSFERS_OFF_MESSAGE } = await import("../lib/refusal-messages.mjs");
const { personLoginEnabled } = await import("../lib/access.mjs");

const NOW = Date.UTC(2026, 11, 24, 12, 0, 0);
const ISO = (ms) => new Date(ms).toISOString();
const CALL_ID = "call_jordan";
const MAYA = "agt_maya";
const LUIS = "agt_luis";
const PRIYA = "agt_priya";

function baseRecords(mode = "demo") {
  const records = seedCallRecords({ settings: { softphone: true, autoRing: false, mode } });
  records[`call:${CALL_ID}`] = {
    id: CALL_ID,
    state: "bridged",
    direction: "inbound",
    agent_id: MAYA,
    queue_id: "q_intake",
    caller_label: "Jordan Alvarez",
    caller_number: "+14155550181",
    connected_at: ISO(NOW - 5000),
    created_at: ISO(NOW - 5000),
    queue_entered_at: ISO(NOW - 5000),
    disposition: null,
    transfer: null,
    joining: null,
    parts: [],
  };
  for (const id of [MAYA, LUIS, PRIYA]) {
    records[`presence:${id}`] = {
      tab: "t1",
      ready: true,
      mic: "granted",
      last_seen_ms: NOW,
      updated_at: ISO(NOW),
    };
  }
  return records;
}

async function resetTables() {
  for (const table of ["auth_sessions", "login_attempts", "users"]) {
    await sql(`delete from ${table}`).catch(() => {});
  }
}

async function makeUser(username, role, agentId = null) {
  const signed = await signedInUser({ username, displayName: username, role, staffId: agentId });
  return signed.cookie;
}

async function withApp(run, { mode = "demo" } = {}) {
  await resetTables();
  const app = await openApp({
    store: new MemoryStore({ records: baseRecords(mode), version: 1 }),
    clock: () => NOW,
    start: false,
  });
  try {
    const maya = await makeUser("route.maya", "agent", MAYA);
    const luis = await makeUser("route.luis", "agent", LUIS);
    const priya = await makeUser("route.priya", "agent", PRIYA);
    const admin = await makeUser("route.admin", "admin", null);
    await run({ app, cookies: { maya, luis, priya, admin } });
  } finally {
    await closeApp();
    await resetTables();
  }
}

function post(cookie, body, id = CALL_ID) {
  return callPOST(
    new Request(`http://127.0.0.1:3100/api/calls/${id}`, {
      method: "POST",
      headers: { host: "127.0.0.1:3100", "content-type": "application/json", cookie },
      body: JSON.stringify(body),
    }),
    { params: Promise.resolve({ id }) },
  );
}

function callRow(app, id = CALL_ID) {
  return app.center.read()[`call:${id}`];
}

test("route transfer actions: start, answer, sendNow, hangUp and saveOutcome use the viewer only", async () => {
  await withApp(async ({ app, cookies }) => {
    const started = await post(cookies.maya, {
      action: "start",
      agentId: LUIS,
      kind: "talk_first",
      target: { kind: "agent", id: LUIS, label: "Luis Ortega" },
    });
    assert.equal(started.status, 200);
    const startedBody = await started.json();
    assert.ok(startedBody.snapshot);
    let call = callRow(app);
    assert.equal(call.transfer.kind, "talk_first");
    assert.equal(call.transfer.from, MAYA);
    assert.equal(call.transfer.to, LUIS);
    assert.equal(call.transfer.state, "offering");
    const transferId = call.transfer.id;

    // The target answers. A route cannot claim the target's socket connected
    // or complete the handover; that comes from the relay.
    const answered = await post(cookies.luis, {
      action: "answer",
      agentId: MAYA,
      transferId,
      socketConnected: true,
    });
    assert.equal(answered.status, 200);
    call = callRow(app);
    assert.equal(call.transfer.state, "accepting");
    assert.equal(call.transfer.socket_connected, false);
    assert.equal(call.agent_id, MAYA);

    // Relay-only events cannot be posted to the route.
    for (const action of [
      "targetConnected",
      "userLive",
      "confirmTimeout",
      "participantLost",
      "participantBack",
      "outsideEvent",
      "outsideTimer",
      "lineAnswer",
      "offerExpired",
      "tick",
      "reap",
      "callerEnded",
    ]) {
      const res = await post(cookies.maya, { action, callId: CALL_ID, agentId: LUIS });
      assert.equal(res.status, 400, action);
    }
    assert.equal(callRow(app).transfer.state, "accepting");

    // The relay reports the target's sound socket connected.
    const connected = await app.submit({
      type: "transfer.targetConnected",
      internal: true,
      callId: CALL_ID,
      agentId: LUIS,
      transferId,
    });
    assert.equal(connected.result.ok, true);
    call = callRow(app);
    assert.equal(call.transfer.state, "consulting");
    assert.equal(call.transfer.to, LUIS);

    const sent = await post(cookies.maya, { action: "sendNow", transferId });
    assert.equal(sent.status, 200);
    call = callRow(app);
    assert.equal(call.agent_id, LUIS);
    // A talk-first handover leaves the transfer in consulting until relay
    // confirms the new owner is live.
    assert.equal(call.transfer.state, "consulting");
    assert.ok(call.gate_staff.includes(LUIS));
    assert.equal(handoverPending(call), true);

    const live = await app.submit({
      type: "transfer.userLive",
      internal: true,
      callId: CALL_ID,
      agentId: LUIS,
      transferId,
    });
    assert.equal(live.result.ok, true);
    call = callRow(app);
    assert.equal(call.transfer, null);
    assert.equal(call.parts.length, 2);
    const [mayaPart, luisPart] = call.parts;
    assert.equal(mayaPart.agent_id, MAYA);
    assert.equal(luisPart.agent_id, LUIS);

    const hung = await post(cookies.luis, { action: "hangUp", agentId: MAYA });
    assert.equal(hung.status, 200);
    call = callRow(app);
    assert.equal(call.state, "ended");
    assert.ok(call.parts.every((part) => part.ended_at !== null));

    // Outcomes: each person saves only their own part; a spoofed body agentId
    // is ignored, so Maya cannot save Luis's part.
    const spoof = await post(cookies.maya, {
      action: "saveOutcome",
      agentId: LUIS,
      partId: luisPart.id,
      outcome: "Resolved",
    });
    assert.equal(spoof.status, 409);
    assert.equal((await spoof.json()).code, "not_owner");
    assert.equal(callRow(app).parts.find((p) => p.id === luisPart.id).outcome, null);

    const mayaSaved = await post(cookies.maya, {
      action: "saveOutcome",
      partId: mayaPart.id,
      outcome: "Resolved",
    });
    assert.equal(mayaSaved.status, 200);
    const luisSaved = await post(cookies.luis, {
      action: "saveOutcome",
      partId: luisPart.id,
      outcome: "Callback scheduled",
      notes: "Fictional follow-up",
    });
    assert.equal(luisSaved.status, 200);
    // Once every part has an outcome the finished call moves to history.
    // The route drains the sender, so the history writer may already have
    // stored the row and removed the pending copy from the Center records.
    assert.equal(callRow(app), undefined);
    const history =
      app.center.read()[`history:${CALL_ID}`] ??
      (await app.historyStore.read([CALL_ID]))[0];
    assert.ok(history);
    assert.equal(history.call.parts.find((p) => p.id === mayaPart.id).outcome, "Resolved");
    assert.equal(history.call.parts.find((p) => p.id === luisPart.id).outcome, "Callback scheduled");
    assert.equal(history.call.wrap_notes, "Fictional follow-up");
  });
});

test("route transfer actions use the posted staff id when the viewer has no staff link", async () => {
  await withApp(async ({ app, cookies }) => {
    const started = await post(cookies.admin, {
      action: "start",
      agentId: MAYA,
      kind: "send_straight",
      target: { kind: "line", id: "q_intake", label: "General Support" },
    });
    const startedText = await started.text();
    if (personLoginEnabled()) {
      // Signed-in people must have their own staff link; a posted id cannot stand in for it.
      assert.notEqual(started.status, 200, startedText);
      assert.equal(callRow(app).state, "bridged");
      return;
    }
    assert.equal(started.status, 200, startedText);
    const call = callRow(app);
    assert.equal(call.state, "queued");
    assert.equal(call.queue_id, "q_intake");
    assert.equal(call.agent_id, null);
    const part = call.parts.at(-1);
    assert.equal(part.agent_id, MAYA);
    assert.equal(part.end_reason, "line");
    assert.equal(part.preset, "Passed to General Support");
    assert.deepEqual(call.avoid_agent_ids, [MAYA]);
  });
});

test("route back brings the dropped owner back at once and refuses other people", async () => {
  await withApp(async ({ app, cookies }) => {
    assert.equal(
      (await post(cookies.maya, {
        action: "start",
        kind: "talk_first",
        target: { kind: "agent", id: LUIS },
      })).status,
      200,
    );
    const transferId = callRow(app).transfer.id;
    assert.equal((await post(cookies.luis, { action: "answer", transferId })).status, 200);
    assert.equal(
      (await app.submit({ type: "transfer.targetConnected", internal: true, callId: CALL_ID, agentId: LUIS, transferId }))
        .result.ok,
      true,
    );
    assert.equal(
      (await app.submit({ type: "transfer.participantLost", internal: true, callId: CALL_ID, agentId: MAYA }))
        .result.ok,
      true,
    );
    assert.equal(callRow(app).transfer.state, "owner_lost");
    assert.ok(callRow(app).owner_lost_at);

    const uninvolved = await post(cookies.priya, { action: "back", transferId });
    assert.equal(uninvolved.status, 403);
    const target = await post(cookies.luis, { action: "back", transferId });
    assert.equal(target.status, 409);
    assert.equal((await target.json()).code, "not_owner");
    assert.equal(callRow(app).transfer.state, "owner_lost");

    const back = await post(cookies.maya, { action: "back", transferId });
    assert.equal(back.status, 200);
    const call = callRow(app);
    assert.equal(call.owner_lost_at, null);
    assert.equal(call.agent_id, MAYA);
    assert.equal(call.transfer.state, "consulting");
    assert.equal(call.parts.find((part) => part.agent_id === MAYA).ended_at, null);
  });
});

test("route transfer actions: bringIn, leave, decline, cancel, goBack and take", async () => {
  await withApp(async ({ app, cookies }) => {
    // Bring in, join through relay, then leave.
    const bringing = await post(cookies.maya, {
      action: "bringIn",
      agentId: LUIS,
      targetId: LUIS,
    });
    assert.equal(bringing.status, 200);
    let call = callRow(app);
    assert.equal(call.transfer.kind, "bring_in");
    assert.equal(call.transfer.to, LUIS);
    let transferId = call.transfer.id;
    assert.equal((await post(cookies.luis, { action: "answer", transferId })).status, 200);
    assert.equal(callRow(app).joining, null);
    assert.equal(
      (await app.submit({ type: "transfer.targetConnected", internal: true, callId: CALL_ID, agentId: LUIS, transferId }))
        .result.ok,
      true,
    );
    assert.equal(callRow(app).joining.agentId, LUIS);
    assert.equal(
      (await app.submit({ type: "transfer.userLive", internal: true, callId: CALL_ID, agentId: LUIS, transferId }))
        .result.ok,
      true,
    );
    call = callRow(app);
    assert.equal(call.parts.length, 2);
    assert.equal(call.agent_id, MAYA);
    const left = await post(cookies.luis, { action: "leave" });
    assert.equal(left.status, 200);
    call = callRow(app);
    assert.equal(call.parts[1].end_reason, "left");
    assert.equal(call.parts[0].ended_at, null);
    assert.equal(call.agent_id, MAYA);
    assert.equal((await post(cookies.luis, { action: "saveOutcome", partId: call.parts[1].id, outcome: "Resolved" })).status, 200);

    // Start a new transfer, then the target declines.
    let res = await post(cookies.maya, {
      action: "start",
      kind: "send_straight",
      target: { kind: "agent", id: LUIS },
    });
    assert.equal(res.status, 200);
    transferId = callRow(app).transfer.id;
    const spoofDecline = await post(cookies.maya, {
      action: "decline",
      agentId: LUIS,
      transferId,
    });
    assert.equal(spoofDecline.status, 409);
    assert.equal(callRow(app).transfer.state, "offering");
    const declined = await post(cookies.luis, { action: "decline", transferId });
    assert.equal(declined.status, 200);
    assert.equal(callRow(app).transfer, null);
    assert.equal(callRow(app).state, "bridged");

    // Start and cancel from the owner.
    res = await post(cookies.maya, {
      action: "start",
      kind: "send_straight",
      target: { kind: "agent", id: LUIS },
    });
    assert.equal(res.status, 200);
    transferId = callRow(app).transfer.id;
    const cancelled = await post(cookies.maya, { action: "cancel", transferId });
    assert.equal(cancelled.status, 200);
    assert.equal(callRow(app).transfer, null);
    assert.equal(callRow(app).agent_id, MAYA);

    // Talk first, target joins consult, then owner goes back.
    res = await post(cookies.maya, {
      action: "start",
      kind: "talk_first",
      target: { kind: "agent", id: LUIS },
    });
    assert.equal(res.status, 200);
    transferId = callRow(app).transfer.id;
    assert.equal((await post(cookies.luis, { action: "answer", transferId })).status, 200);
    assert.equal(
      (await app.submit({ type: "transfer.targetConnected", internal: true, callId: CALL_ID, agentId: LUIS, transferId }))
        .result.ok,
      true,
    );
    assert.equal(callRow(app).transfer.state, "consulting");
    const wentBack = await post(cookies.maya, { action: "goBack", transferId });
    assert.equal(wentBack.status, 200);
    call = callRow(app);
    assert.equal(call.transfer, null);
    assert.equal(call.agent_id, MAYA);
    assert.equal(call.state, "bridged");

    // Talk first again, owner is lost, target takes the caller.
    res = await post(cookies.maya, {
      action: "start",
      kind: "talk_first",
      target: { kind: "agent", id: LUIS },
    });
    assert.equal(res.status, 200);
    transferId = callRow(app).transfer.id;
    assert.equal((await post(cookies.luis, { action: "answer", transferId })).status, 200);
    assert.equal(
      (await app.submit({ type: "transfer.targetConnected", internal: true, callId: CALL_ID, agentId: LUIS, transferId }))
        .result.ok,
      true,
    );
    assert.equal(
      (await app.submit({ type: "transfer.participantLost", internal: true, callId: CALL_ID, agentId: MAYA }))
        .result.ok,
      true,
    );
    assert.equal(callRow(app).transfer.state, "owner_lost");
    const taken = await post(cookies.luis, { action: "take", transferId });
    assert.equal(taken.status, 200);
    call = callRow(app);
    assert.equal(call.transfer, null);
    assert.equal(call.agent_id, LUIS);
    assert.equal(call.state, "bridged");
  });
});

test("route transfer refusals answer 409 with the code, unknown people 403, bad input 409", async () => {
  await withApp(async ({ app, cookies }) => {
    // An account not linked to staff cannot act as a person.
    const admin = await post(cookies.admin, {
      action: "start",
      kind: "send_straight",
      target: { kind: "agent", id: LUIS },
    });
    assert.equal(admin.status, 403);

    const started = await post(cookies.maya, {
      action: "start",
      kind: "send_straight",
      target: { kind: "agent", id: LUIS },
    });
    assert.equal(started.status, 200);
    const transferId = callRow(app).transfer.id;

    // Uninvolved agent is refused before the rule runs.
    const priya = await post(cookies.priya, { action: "answer", transferId });
    assert.equal(priya.status, 403);

    // Neither owner nor target can press each other's buttons.
    const notOwner = await post(cookies.luis, { action: "cancel", transferId });
    assert.equal(notOwner.status, 409);
    assert.equal((await notOwner.json()).code, "not_owner");
    const notTarget = await post(cookies.maya, { action: "answer", transferId });
    assert.equal(notTarget.status, 409);
    assert.equal((await notTarget.json()).code, "stale");

    // Invalid outside number and stale outcome are refusals with codes.
    const badNumber = await post(cookies.maya, {
      action: "start",
      kind: "send_straight",
      target: { kind: "outside", number: "12" },
    });
    // Existing offer keeps the transfer busy, but the number is checked first.
    assert.equal(badNumber.status, 409);
    assert.equal((await badNumber.json()).code, "invalid_number");
    const stale = await post(cookies.maya, {
      action: "saveOutcome",
      partId: "part_missing",
      outcome: "Resolved",
    });
    assert.equal(stale.status, 409);
    assert.equal((await stale.json()).code, "stale");
    assert.equal((await post(cookies.maya, { action: "bogus" })).status, 400);

    // Old direct call-transfer actions are gone; only transfer screen actions remain.
    for (const action of ["blind_transfer", "consult_transfer", "consult_complete", "consult_cancel"]) {
      assert.equal((await post(cookies.maya, { action })).status, 400);
    }
    assert.equal(callRow(app).transfer.state, "offering");
  });
});


test("route refuses a picked person who became busy and keeps the caller connected", async () => {
  await withApp(async ({ app, cookies }) => {
    const before = app.read({ role: "agent", agentId: MAYA });
    assert.equal(before.snapshot.presence[LUIS].state, "Available");

    // Luis becomes busy in the same second the sender picks him.
    await app.submit({ type: "agent.status", internal: true, agentId: LUIS, status: "Busy", now: NOW });

    const res = await post(cookies.maya, {
      action: "start",
      kind: "talk_first",
      target: { kind: "agent", id: LUIS, label: "Luis Ortega" },
    });
    assert.equal(res.status, 409);
    const body = await res.json();
    assert.equal(body.code, "agent_busy");

    const call = callRow(app);
    assert.equal(call.state, "bridged");
    assert.equal(call.agent_id, MAYA);
    assert.equal(call.transfer, null);
    assert.equal(call.agent_id, MAYA);

    const bringIn = await post(cookies.maya, { action: "bringIn", targetId: LUIS });
    assert.equal(bringIn.status, 409);
    assert.equal((await bringIn.json()).code, "agent_busy");
    assert.equal(callRow(app).state, "bridged");
    assert.equal(callRow(app).transfer, null);

    // After the refresh the list shows Luis busy and blocked, and the message explains why.
    const after = app.read({ role: "agent", agentId: MAYA });
    const record = buildRecord({
      call: after.snapshot.calls.find((c) => c.id === CALL_ID),
      staff: after.snapshot.staff,
      lines: after.snapshot.lines,
      presence: after.snapshot.presence,
      viewerId: MAYA,
      now: NOW,
      panel: "transfer",
    });
    assert.equal(record.screen, "live");
    const row = record.picker.rows.find((r) => r.id === LUIS);
    assert.equal(row.status, "Busy");
    assert.equal(row.blocked, true);
    assert.equal(row.reason, "not_available");
    assert.match(errorText("agent_busy"), /busy/);
    assert.match(errorText("agent_busy"), /caller is still with you/i);
  });
});

test("transfer outside numbers are refused before dialing in live mode with plain words", async () => {
  const previousAllow = process.env.TELNYX_ALLOWED_DESTINATIONS;
  delete process.env.TELNYX_ALLOWED_DESTINATIONS;
  try {
    await withApp(
      async ({ app, cookies }) => {
        const cases = [
          ["+13125550199", "DESTINATION_SAMPLE", /made-up sample number/],
          ["+19005550100", "DESTINATION_PREMIUM", /premium-rate numbers/],
          ["+12028675304", "DESTINATION_BLOCKED", /another app/],
          ["+12028675302", "DESTINATION_AI_TEST", /AI test numbers/],
        ];
        for (const [number, code, words] of cases) {
          const res = await post(cookies.maya, {
            action: "start",
            kind: "send_straight",
            target: { kind: "outside", number },
          });
          assert.equal(res.status, 409, `${number} refused`);
          const body = await res.json();
          assert.equal(body.code, code, `${number} code`);
          assert.match(errorText(body.code), words);
          const call = callRow(app);
          assert.equal(call.state, "bridged", `${number} leaves the caller connected`);
          assert.equal(call.transfer, null, `${number} starts no transfer`);
        }
      },
      { mode: "live" },
    );
  } finally {
    if (previousAllow === undefined) delete process.env.TELNYX_ALLOWED_DESTINATIONS;
    else process.env.TELNYX_ALLOWED_DESTINATIONS = previousAllow;
  }
});

test("transfer outside numbers honor the live allowlist and demo still allows sample numbers", async () => {
  const previousAllow = process.env.TELNYX_ALLOWED_DESTINATIONS;
  process.env.TELNYX_ALLOWED_DESTINATIONS = "+12028675300";
  try {
    await withApp(
      async ({ cookies }) => {
        const res = await post(cookies.maya, {
          action: "start",
          kind: "talk_first",
          target: { kind: "outside", number: "+14152061234" },
        });
        assert.equal(res.status, 409);
        const body = await res.json();
        assert.equal(body.code, "DESTINATION_NOT_ALLOWLISTED");
        assert.match(errorText(body.code), /allowed list/);
      },
      { mode: "live" },
    );
    await withApp(async ({ app, cookies }) => {
      const res = await post(cookies.maya, {
        action: "start",
        kind: "talk_first",
        target: { kind: "outside", number: "+13125550199" },
      });
      assert.equal(res.status, 200, "demo mode keeps sample numbers available");
      assert.equal(callRow(app).transfer.target.id, "+13125550199");
    });
  } finally {
    if (previousAllow === undefined) delete process.env.TELNYX_ALLOWED_DESTINATIONS;
    else process.env.TELNYX_ALLOWED_DESTINATIONS = previousAllow;
  }
});

test("route refuses a new transfer plainly while transfers are off and leaves the call unchanged", async () => {
  await withApp(async ({ app, cookies }) => {
    const previous = process.env.CC_TRANSFERS;
    process.env.CC_TRANSFERS = "0";
    try {
      const before = app.center.version;
      const started = await post(cookies.maya, {
        action: "start",
        kind: "talk_first",
        target: { kind: "agent", id: LUIS, label: "Luis Ortega" },
      });
      assert.equal(started.status, 409);
      const body = await started.json();
      assert.equal(body.code, "transfers_off");
      assert.equal(body.error, TRANSFERS_OFF_MESSAGE);
      assert.equal(app.center.version, before);
      assert.equal(callRow(app).transfer, null);

      const bring = await post(cookies.maya, { action: "bringIn", targetId: LUIS });
      assert.equal(bring.status, 409);
      const bringBody = await bring.json();
      assert.equal(bringBody.code, "transfers_off");
      assert.equal(bringBody.error, TRANSFERS_OFF_MESSAGE);
      assert.equal(app.center.version, before);
    } finally {
      if (previous === undefined) delete process.env.CC_TRANSFERS;
      else process.env.CC_TRANSFERS = previous;
    }
  });
});
