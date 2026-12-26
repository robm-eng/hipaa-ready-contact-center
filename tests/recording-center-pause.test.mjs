import test from "node:test";
import assert from "node:assert/strict";

process.env.CC_PERSON_LOGIN = "1";
process.env.CC_SESSION_SECRET = "recording-pause-test-secret-0123456789abcdef0123456789";
process.env.CC_LOCAL_DB_PATH = ":memory:";
delete process.env.TELNYX_API_KEY;
delete process.env.TELNYX_PUBLIC_KEY;

const {
  ensureRuntime,
  resetRuntimeForTests,
  seedCenterRecords,
  readCenterRecords,
  pauseSender,
  drainSenderAt,
} = await import("./helpers/center-harness.mjs");
const { signedInUser } = await import("./helpers/person.mjs");
const { POST: pausePOST } = await import("../app/api/recordings/pause/route.js");

function req(url, { method = "POST", cookie, body } = {}) {
  return new Request(url, {
    method,
    headers: {
      host: "127.0.0.1:3100",
      "content-type": "application/json",
      ...(cookie ? { cookie } : {}),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

test("pause route submits recording.pause to the Center in one trip and refuses another agent", async () => {
  await resetRuntimeForTests();
  await ensureRuntime();
  // Hold the background sender while reading saved rows: the test checks the
  // saved command rows, not how fast the sender delivers them.
  await pauseSender(async () => {
    const nowIso = new Date().toISOString();
    const callId = "call-center-pause-1";
    const otherCallId = "call-center-pause-2";
    const recording = {
      id: "rec_center_pause_1",
      status: "on",
      staff_paused: false,
      hold_paused: false,
      wanted: false,
      attempts: 0,
      started_at: nowIso,
      leg: "cc-caller-pause",
    };
    await seedCenterRecords({
      [`call:${callId}`]: {
        id: callId,
        state: "bridged",
        direction: "inbound",
        agent_id: "agt_maya",
        connected_at: nowIso,
        created_at: nowIso,
        updated_at: nowIso,
        recording,
        legs: [],
      },
      [`call:${otherCallId}`]: {
        id: otherCallId,
        state: "bridged",
        direction: "inbound",
        agent_id: "agt_luis",
        connected_at: nowIso,
        created_at: nowIso,
        updated_at: nowIso,
        recording: { ...recording, id: "rec_center_pause_2", leg: "cc-caller-pause-2" },
        legs: [],
      },
    });
    const maya = await signedInUser({
      username: "pause.maya",
      role: "agent",
      staffId: "agt_maya",
    });
    const luis = await signedInUser({
      username: "pause.luis",
      role: "agent",
      staffId: "agt_luis",
    });

    const refused = await pausePOST(
      req("http://127.0.0.1:3100/api/recordings/pause", {
        cookie: luis.cookie,
        body: { callId, paused: true },
      }),
    );
    assert.equal(refused.status, 403);

    const owned = await pausePOST(
      req("http://127.0.0.1:3100/api/recordings/pause", {
        cookie: maya.cookie,
        body: { callId, paused: true },
      }),
    );
    assert.equal(owned.status, 200);
    const body = await owned.json();
    assert.equal(body.accepted, true);
    assert.equal(body.recording.staff_paused, true);
    // The accepted status stays "on" until Telnyx accepts the pause.
    assert.equal(body.recording.status, "on");
    const records = await readCenterRecords();
    assert.equal(records[`call:${callId}`].recording.staff_paused, true);
    const commands = Object.values(records).filter(
      (row) => row && row.kind === "command" && row.command === "record_pause",
    );
    assert.equal(commands.length, 1);
    assert.equal(commands[0].callId, callId);
    assert.equal(records[`call:${otherCallId}`].recording.staff_paused, false);

    // Let the sender deliver the saved pause in demo mode so Telnyx acceptance
    // (status paused) arrives before Resume is pressed.
    await drainSenderAt();

    const resumed = await pausePOST(
      req("http://127.0.0.1:3100/api/recordings/pause", {
        cookie: maya.cookie,
        body: { callId, paused: false },
      }),
    );
    assert.equal(resumed.status, 200);
    const resumeBody = await resumed.json();
    assert.equal(resumeBody.accepted, true);
    assert.equal(resumeBody.recording.staff_paused, false);
    const after = await readCenterRecords();
    assert.equal(
      Object.values(after).some(
        (row) => row && row.kind === "command" && row.command === "record_resume",
      ),
      true,
    );
  });
});
