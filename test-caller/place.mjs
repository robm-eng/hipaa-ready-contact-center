import { createTelnyxClient } from "../lib/telnyx-client.mjs";
import {
  ASSISTANT_NAME,
  DEFAULT_SCENARIO,
  DESK_NUMBER,
  assistantBody,
  dialBody,
  findAssistant,
  findCallControlApp,
  pickFromNumber,
  scenarioConfig,
  testAssistantNeedsHardening,
  testAssistantNeedsTools,
  testAssistantUpdateBody,
} from "./caller.mjs";

async function ensureAssistant(client) {
  const existing = findAssistant(await client.request("GET", "/ai/assistants?page[size]=50"));
  if (existing?.id) {
    if (!testAssistantNeedsHardening(existing) && !testAssistantNeedsTools(existing)) return existing;
    const updated = await client.request(
      "POST",
      `/ai/assistants/${encodeURIComponent(existing.id)}`,
      testAssistantUpdateBody(existing),
    );
    return updated?.data ?? updated ?? existing;
  }
  const created = await client.request("POST", "/ai/assistants", assistantBody());
  return created?.data ?? created;
}

export async function prepareTestCaller(client = createTelnyxClient()) {
  const assistant = await ensureAssistant(client);
  const from = pickFromNumber(await client.listPhoneNumbers(), DESK_NUMBER);
  const app = findCallControlApp(await client.listCallControlApplications());
  if (!app?.id) {
    throw Object.assign(new Error("No Call Control application was found on this account."), { status: 400 });
  }
  return {
    assistantName: ASSISTANT_NAME,
    assistantId: assistant.id,
    recordingEnabled: assistant?.telephony_settings?.recording_settings?.enabled === true,
    dataRetention: assistant?.privacy_settings?.data_retention === true,
    postConversationEnabled: assistant?.post_conversation_settings?.enabled === true,
    transcriptModel: assistant?.transcription?.model ?? "",
    from,
    to: scenarioConfig(DEFAULT_SCENARIO).to,
    connectionId: app.id,
  };
}

export async function placeTestCall(client = createTelnyxClient(), options = {}) {
  const prepared = await prepareTestCaller(client);
  const scenario = options.scenario || DEFAULT_SCENARIO;
  const config = scenarioConfig(scenario);
  const to = options.to || config.to;
  const call = await client.dial(
    dialBody({
      from: prepared.from,
      to,
      connectionId: prepared.connectionId,
      assistantId: prepared.assistantId,
      scenario,
      instructions: options.instructions,
      greeting: options.greeting,
      dynamicVariables: options.dynamicVariables,
    }),
  );
  return {
    ...prepared,
    to,
    scenario,
    callControlId: call?.data?.call_control_id ?? "",
  };
}
