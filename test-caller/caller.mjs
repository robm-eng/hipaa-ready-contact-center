export const ASSISTANT_NAME = "Contact Center Test Caller";
export const DESK_NUMBER = "+12028675303";
export const CONTACT_CENTER_NUMBER = "+12028675300";
export const PREFERRED_FROM_NUMBER = "+12028675302";
export const UNTOUCHED_NUMBERS = Object.freeze(["+12028675304"]);

export const INSTRUCTIONS = [
  "You are Jordan, a fictional caller placing a test call.",
  "You are not a patient. Do not invent or repeat a diagnosis, medication, address, date of birth, or real person's medical information.",
  "Say that you are calling to test the phone.",
  "When you hear a phone menu, wait until the menu finishes, press 1 with the send DTMF tool, and stay on the line.",
  "Answer questions with short test replies.",
  "When the other person says goodbye or asks you to hang up, say goodbye and use the hangup tool to end the call.",
  "Keep the call under two minutes.",
].join(" ");

export const DIRECT_INSTRUCTIONS = [
  "You are Jordan, a fictional caller placing a test call to the contact-center test phone.",
  "You are not a patient. Do not invent or repeat a diagnosis, medication, address, date of birth, or real person's medical information.",
  "Say that you are calling to test the phone.",
  "Answer questions with short test replies.",
  "When the other person says goodbye or asks you to hang up, say goodbye and use the hangup tool to end the call.",
  "Keep the call under two minutes.",
].join(" ");

export const REFERRAL_INSTRUCTIONS = [
  "You are Jordan, a fictional caller placing a test call.",
  "You are not a patient. Do not invent or repeat a diagnosis, medication, address, date of birth, or real person's medical information.",
  "Say that you are calling to test the phone.",
  "When you hear a phone menu, wait until the menu finishes, press 2 with the send DTMF tool, and stay on the line.",
  "Answer questions with short test replies.",
  "When the other person says goodbye or asks you to hang up, say goodbye and use the hangup tool to end the call.",
  "Keep the call under two minutes.",
].join(" ");

export const CALLBACK_INSTRUCTIONS = [
  "You are Jordan, a fictional caller placing a test call.",
  "You are not a patient. Do not invent or repeat a diagnosis, medication, address, date of birth, or real person's medical information.",
  "Say that you are calling to test the phone.",
  "When you hear a phone menu, wait until the menu finishes, press 4 with the send DTMF tool, and wait for the callback confirmation.",
  "Answer questions with short test replies.",
  "When the other person says goodbye or asks you to hang up, say goodbye and use the hangup tool to end the call.",
  "Keep the call under two minutes.",
].join(" ");

export const SCENARIOS = Object.freeze({
  ivr: Object.freeze({
    to: CONTACT_CENTER_NUMBER,
    instructions: INSTRUCTIONS,
    greeting: "Hi, this is Jordan. I am calling to test the phone.",
  }),
  direct: Object.freeze({
    to: DESK_NUMBER,
    instructions: DIRECT_INSTRUCTIONS,
    greeting: "Hi, this is Jordan. I am calling to test the phone.",
  }),
  referral: Object.freeze({
    to: CONTACT_CENTER_NUMBER,
    instructions: REFERRAL_INSTRUCTIONS,
    greeting: "Hi, this is Jordan. I am calling to test the phone.",
  }),
  callback: Object.freeze({
    to: CONTACT_CENTER_NUMBER,
    instructions: CALLBACK_INSTRUCTIONS,
    greeting: "Hi, this is Jordan. I am calling to test the phone.",
  }),
});

export const DEFAULT_SCENARIO = "ivr";

export const TEST_ASSISTANT_TOOLS = Object.freeze([
  Object.freeze({ type: "send_dtmf", send_dtmf: Object.freeze({}) }),
  Object.freeze({
    type: "hangup",
    hangup: Object.freeze({ description: "End the test call after saying goodbye." }),
  }),
]);

// Test-only exception: this fictional Telnyx AI test assistant records and
// retains its own test calls so the operator and review scripts can inspect
// them. It uses fictional data only and is not part of the product. Product
// calls never turn recording or transcription on.
export const TEST_RECORDING_SETTINGS = Object.freeze({
  enabled: true,
  channels: "dual",
  format: "mp3",
  stop_on_conversation_end: true,
  redaction: [],
});

export const TEST_PRIVACY_SETTINGS = Object.freeze({
  data_retention: true,
});

export const TEST_POST_CONVERSATION_SETTINGS = Object.freeze({
  enabled: false,
});

export const TEST_TRANSCRIPTION_SETTINGS = Object.freeze({
  model: "deepgram/flux",
  language: "en",
});

export function assistantBody() {
  return {
    name: ASSISTANT_NAME,
    instructions: INSTRUCTIONS,
    greeting: SCENARIOS[DEFAULT_SCENARIO].greeting,
    enabled_features: ["telephony"],
    tools: TEST_ASSISTANT_TOOLS.map((tool) => JSON.parse(JSON.stringify(tool))),
    telephony_settings: {
      time_limit_secs: 120,
      recording_settings: { ...TEST_RECORDING_SETTINGS },
    },
    privacy_settings: { ...TEST_PRIVACY_SETTINGS },
    post_conversation_settings: { ...TEST_POST_CONVERSATION_SETTINGS },
    transcription: { ...TEST_TRANSCRIPTION_SETTINGS },
  };
}

export function testAssistantNeedsHardening(assistant) {
  const recording = assistant?.telephony_settings?.recording_settings;
  const privacy = assistant?.privacy_settings;
  const post = assistant?.post_conversation_settings;
  return (
    recording?.enabled !== true ||
    privacy?.data_retention !== true ||
    post?.enabled === true
  );
}

export const testAssistantNeedsRecording = testAssistantNeedsHardening;

export function testAssistantTools(assistant) {
  const existing = Array.isArray(assistant?.tools) ? assistant.tools : [];
  const types = new Set(existing.filter((tool) => tool?.shared !== true).map((tool) => tool?.type));
  if (types.has("send_dtmf") && types.has("hangup")) {
    // Keep existing definitions but guarantee our two required tools are present.
    return null;
  }
  const preserved = existing.filter(
    (tool) => tool?.shared !== true && !["send_dtmf", "hangup"].includes(tool?.type),
  );
  return [
    ...preserved,
    ...TEST_ASSISTANT_TOOLS.map((tool) => JSON.parse(JSON.stringify(tool))),
  ];
}

export function testAssistantNeedsTools(assistant) {
  const existing = Array.isArray(assistant?.tools) ? assistant.tools : [];
  const types = new Set(existing.filter((tool) => tool?.shared !== true).map((tool) => tool?.type));
  const instructions = String(assistant?.instructions ?? "");
  return (
    !types.has("send_dtmf") ||
    !types.has("hangup") ||
    !/menu/i.test(instructions) ||
    !/DTMF/i.test(instructions)
  );
}

export function testAssistantUpdateBody(assistant) {
  const telephony = assistant?.telephony_settings ?? {};
  const update = {
    instructions: INSTRUCTIONS,
    tools: testAssistantTools(assistant) ?? TEST_ASSISTANT_TOOLS.map((tool) => JSON.parse(JSON.stringify(tool))),
    telephony_settings: {
      ...telephony,
      recording_settings: {
        ...(telephony.recording_settings ?? {}),
        ...TEST_RECORDING_SETTINGS,
      },
    },
    privacy_settings: {
      ...(assistant?.privacy_settings ?? {}),
      ...TEST_PRIVACY_SETTINGS,
    },
    post_conversation_settings: {
      ...(assistant?.post_conversation_settings ?? {}),
      ...TEST_POST_CONVERSATION_SETTINGS,
    },
  };
  if (!assistant?.transcription?.model) {
    update.transcription = { ...TEST_TRANSCRIPTION_SETTINGS };
  }
  return update;
}

export function phoneNumbersFrom(payload) {
  const rows = payload?.data ?? payload ?? [];
  return rows
    .map((row) => String(row.phone_number ?? row ?? "").trim())
    .filter(Boolean);
}

export function pickFromNumber(numbers, deskNumber = DESK_NUMBER) {
  const values = phoneNumbersFrom(Array.isArray(numbers) ? { data: numbers.map((value) => ({ phone_number: value })) } : numbers);
  const blocked = new Set([deskNumber, CONTACT_CENTER_NUMBER, ...UNTOUCHED_NUMBERS]);
  if (values.includes(PREFERRED_FROM_NUMBER) && !blocked.has(PREFERRED_FROM_NUMBER)) {
    return PREFERRED_FROM_NUMBER;
  }
  const other = values.find((value) => !blocked.has(value));
  if (!other) {
    const error = new Error(
      "The test caller needs a different Telnyx number to call from. The desk, contact-center, and untouched dialer numbers cannot be used as the caller.",
    );
    error.status = 400;
    throw error;
  }
  return other;
}

export function findAssistant(payload, name = ASSISTANT_NAME) {
  const rows = payload?.data ?? [];
  return rows.find((row) => row.name === name) ?? null;
}

export function findCallControlApp(payload, name = "Contact Center") {
  const rows = payload?.data ?? [];
  return rows.find((row) => row.application_name === name) ?? rows[0] ?? null;
}

export function scenarioConfig(scenario = DEFAULT_SCENARIO) {
  const config = SCENARIOS[scenario];
  if (!config) {
    const error = new Error(`Unknown test-caller scenario: ${scenario}`);
    error.status = 400;
    throw error;
  }
  return config;
}

export function dialBody({
  from,
  to,
  connectionId,
  assistantId,
  scenario = DEFAULT_SCENARIO,
  instructions,
  greeting,
  dynamicVariables,
}) {
  const config = scenarioConfig(scenario);
  const target = String(to ?? config.to).trim();
  if (!from || from === target) {
    const error = new Error("Choose a caller number that is different from the destination.");
    error.status = 400;
    throw error;
  }
  if (from === DESK_NUMBER || from === CONTACT_CENTER_NUMBER) {
    const error = new Error("Use the dedicated test-caller number, not the desk or contact-center number.");
    error.status = 400;
    throw error;
  }
  if (UNTOUCHED_NUMBERS.includes(from)) {
    const error = new Error("The untouched Telnyx Voice Dialer number cannot be used as the test caller.");
    error.status = 400;
    throw error;
  }
  if (!connectionId || !assistantId) {
    const error = new Error("A Call Control application and an assistant are required.");
    error.status = 400;
    throw error;
  }
  const assistant = {
    id: assistantId,
    instructions: instructions ?? config.instructions,
    greeting: greeting ?? config.greeting,
  };
  if (dynamicVariables && Object.keys(dynamicVariables).length > 0) {
    assistant.dynamic_variables = dynamicVariables;
  }
  return {
    to: target,
    from,
    connection_id: connectionId,
    assistant,
  };
}
