import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import {
  ASSISTANT_NAME,
  CONTACT_CENTER_NUMBER,
  DESK_NUMBER,
  PREFERRED_FROM_NUMBER,
  assistantBody,
  dialBody,
  findAssistant,
  findCallControlApp,
  pickFromNumber,
  testAssistantNeedsRecording,
  testAssistantNeedsTools,
  testAssistantUpdateBody,
} from "../test-caller/caller.mjs";
import { explainCall } from "../test-caller/report.mjs";

test("test caller enables recording and transcript retention only for the fictional test assistant", () => {
  const body = assistantBody();
  assert.equal(body.name, ASSISTANT_NAME);
  assert.equal(body.enabled_features.includes("telephony"), true);
  assert.equal(body.enabled_features.includes("messaging"), false);
  assert.equal(body.telephony_settings.recording_settings.enabled, true);
  assert.equal(body.telephony_settings.recording_settings.channels, "dual");
  assert.equal(body.telephony_settings.recording_settings.format, "mp3");
  assert.equal(body.telephony_settings.recording_settings.stop_on_conversation_end, true);
  assert.equal(body.privacy_settings.data_retention, true);
  assert.equal(body.post_conversation_settings.enabled, false);
  assert.equal(body.transcription.model, "deepgram/flux");
  assert.equal(body.transcription.language, "en");
  assert.equal(body.telephony_settings.time_limit_secs, 120);
  assert.match(body.instructions, /not a patient/);
  assert.doesNotMatch(body.instructions, /diagnosis:/i);

  assert.equal(
    testAssistantNeedsRecording({
      telephony_settings: { recording_settings: { enabled: false } },
      privacy_settings: { data_retention: true },
      post_conversation_settings: { enabled: false },
      transcription: { model: "deepgram/flux" },
    }),
    true,
  );
  assert.equal(
    testAssistantNeedsRecording({
      telephony_settings: { recording_settings: { enabled: true } },
      privacy_settings: { data_retention: true },
      post_conversation_settings: { enabled: false },
    }),
    false,
  );
  assert.equal(
    testAssistantNeedsRecording({
      telephony_settings: { recording_settings: { enabled: true } },
      privacy_settings: { data_retention: false },
      post_conversation_settings: { enabled: false },
    }),
    true,
  );
  assert.equal(testAssistantNeedsRecording({ telephony_settings: { recording_settings: { enabled: true } } }), true);
  const update = testAssistantUpdateBody({
    telephony_settings: { time_limit_secs: 90, recording_settings: { enabled: false, format: "wav" } },
    privacy_settings: { data_retention: false },
    post_conversation_settings: { enabled: true },
    transcription: { model: "deepgram/flux" },
  });
  assert.equal(update.telephony_settings.time_limit_secs, 90);
  assert.equal(update.telephony_settings.recording_settings.enabled, true);
  assert.equal(update.telephony_settings.recording_settings.format, "mp3");
  assert.equal(update.privacy_settings.data_retention, true);
  assert.equal(update.post_conversation_settings.enabled, false);
  assert.equal("transcription" in update, false);

  const toolTypes = body.tools.map((tool) => tool.type);
  assert.deepEqual(toolTypes.sort(), ["hangup", "send_dtmf"]);
  assert.match(body.instructions, /press 1/i);
  assert.match(body.instructions, /DTMF/);
  assert.equal(testAssistantNeedsTools(body), false);
  assert.equal(testAssistantNeedsTools({ instructions: "old", tools: [] }), true);
  assert.equal(update.tools.some((tool) => tool.type === "send_dtmf"), true);
  assert.equal(update.tools.some((tool) => tool.type === "hangup"), true);
  assert.match(update.instructions, /menu/i);
});

test("product call code never enables recording or transcription", async () => {
  const productFiles = [
    "lib/telnyx-client.mjs",
    "lib/center/calls.mjs",
    "lib/center/execute.mjs",
    "lib/center/webhooks.mjs",
    "lib/call-engine.mjs",
    "app/api/calls/route.js",
    "app/api/clinician/calls/route.js",
  ];
  for (const file of productFiles) {
    const source = await readFile(file, "utf8");
    for (const needle of ["recording_settings", "record_audio", "transcription", "enable_recording", "record_channels"]) {
      assert.equal(source.includes(needle), false, `${file} must not enable ${needle}`);
    }
  }
  const caller = await readFile("test-caller/caller.mjs", "utf8");
  assert.match(caller, /Test-only exception/);
});

test("test caller uses the dedicated number and never the desk, contact-center, or untouched dialer number", () => {
  assert.equal(PREFERRED_FROM_NUMBER, "+12028675302");
  assert.equal(CONTACT_CENTER_NUMBER, "+12028675300");
  assert.equal(DESK_NUMBER, "+12028675303");
  assert.equal(
    pickFromNumber(["+12028675303", "+12028675302", "+12028675304"]),
    "+12028675302",
  );
  assert.equal(
    pickFromNumber(["+12028675303", "+13125550100"]),
    "+13125550100",
  );
  assert.throws(() => pickFromNumber(["+12028675303"]));
  assert.throws(() => pickFromNumber(["+12028675303", "+12028675300"]));
  assert.throws(() => pickFromNumber(["+12028675303", "+12028675304"]));

  const dial = dialBody({
    from: PREFERRED_FROM_NUMBER,
    to: DESK_NUMBER,
    connectionId: "conn_test",
    assistantId: "assistant-test",
    scenario: "direct",
  });
  assert.equal(dial.to, DESK_NUMBER);
  assert.equal(dial.from, PREFERRED_FROM_NUMBER);
  assert.equal(dial.connection_id, "conn_test");
  assert.equal(dial.assistant.id, "assistant-test");
  assert.match(dial.assistant.instructions, /test phone/i);
  assert.ok(dial.assistant.greeting.length > 0);

  const ivrDial = dialBody({
    from: PREFERRED_FROM_NUMBER,
    connectionId: "conn_test",
    assistantId: "assistant-test",
  });
  assert.equal(ivrDial.to, CONTACT_CENTER_NUMBER);
  assert.match(ivrDial.assistant.instructions, /press 1/i);
  assert.match(ivrDial.assistant.instructions, /DTMF/);

  assert.throws(() => dialBody({
    from: DESK_NUMBER,
    to: DESK_NUMBER,
    connectionId: "conn_test",
    assistantId: "assistant-test",
  }));
  assert.throws(() => dialBody({
    from: "+12028675304",
    to: DESK_NUMBER,
    connectionId: "conn_test",
    assistantId: "assistant-test",
  }));
  assert.throws(() => dialBody({
    from: "+12028675300",
    to: CONTACT_CENTER_NUMBER,
    connectionId: "conn_test",
    assistantId: "assistant-test",
  }));
});

test("test caller finds the named assistant and Call Control app", () => {
  assert.equal(
    findAssistant({ data: [{ id: "a1", name: "Other" }, { id: "a2", name: ASSISTANT_NAME }] }).id,
    "a2",
  );
  assert.equal(
    findCallControlApp({
      data: [
        { id: "app_other", application_name: "Something else" },
        { id: "app_eval", application_name: "Contact Center" },
      ],
    }).id,
    "app_eval",
  );
});

test("test caller script does not contain a copied API key", async () => {
  const source = await readFile("test-caller/call-desk.mjs", "utf8");
  const place = await readFile("test-caller/place.mjs", "utf8");
  assert.match(source, /loadLocalEnv/);
  assert.match(source, /prepareTestCaller/);
  assert.match(place, /ensureAssistant/);
  assert.doesNotMatch(source, /Bearer\s+[A-Za-z0-9._-]{20,}/);
  assert.doesNotMatch(place, /KEY_[A-Za-z0-9]{20,}/);
});

test("call status explains whether the desk was answered", () => {
  assert.match(
    explainCall({ alive: false, duration: 0, hangupCause: "no_answer", hangupSource: "callee", state: "hangup" }),
    /did not answer/,
  );
  assert.match(
    explainCall({ alive: false, duration: 12, hangupCause: "normal_clearing", hangupSource: "caller", state: "hangup" }),
    /answered/,
  );
  assert.match(explainCall({ alive: true, duration: 2, hangupCause: "", hangupSource: "", state: "active" }), /still has this call up/);
});


