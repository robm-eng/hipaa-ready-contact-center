// Contract fixtures for the fake Telnyx QA server.
//
// Field names follow the official Telnyx documentation examples (fetched
// 2026-12-22). Values are synthetic U.S. test numbers so no real traffic or
// patient data is ever involved. The fixture envelope matches Telnyx's
// standard webhook envelope: { data: { record_type, event_type, id,
// occurred_at, payload }, meta: { attempt, delivered_to } }.
//
// Sources:
// - Voice API webhooks: https://developers.telnyx.com/docs/voice/programmable-voice/voice-api-webhooks
// - Call answered: https://developers.telnyx.com/api-reference/callbacks/call-answered
// - Call bridged: https://developers.telnyx.com/api-reference/callbacks/call-bridged
// - Call hangup: https://developers.telnyx.com/api-reference/callbacks/call-hangup
// - Call DTMF received: https://developers.telnyx.com/api-reference/callbacks/call-dtmf-received
// - Call speak ended: https://developers.telnyx.com/api-reference/callbacks/call-speak-ended
// - Call gather ended: https://developers.telnyx.com/api-reference/callbacks/call-gather-ended
// - Machine detection ended: https://developers.telnyx.com/api-reference/callbacks/call-machine-detection-ended
// - Programmable Fax webhooks: https://developers.telnyx.com/docs/programmable-fax/receiving-webhooks
// - Messaging webhooks: https://developers.telnyx.com/docs/messaging/messages/receiving-webhooks

export const CONTRACT_SOURCES = {
  voiceWebhooks: "https://developers.telnyx.com/docs/voice/programmable-voice/voice-api-webhooks",
  callAnswered: "https://developers.telnyx.com/api-reference/callbacks/call-answered",
  callBridged: "https://developers.telnyx.com/api-reference/callbacks/call-bridged",
  callHangup: "https://developers.telnyx.com/api-reference/callbacks/call-hangup",
  callDtmfReceived: "https://developers.telnyx.com/api-reference/callbacks/call-dtmf-received",
  callSpeakEnded: "https://developers.telnyx.com/api-reference/callbacks/call-speak-ended",
  callGatherEnded: "https://developers.telnyx.com/api-reference/callbacks/call-gather-ended",
  callMachineDetectionEnded:
    "https://developers.telnyx.com/api-reference/callbacks/call-machine-detection-ended",
  faxWebhooks: "https://developers.telnyx.com/docs/programmable-fax/receiving-webhooks",
  messagingWebhooks: "https://developers.telnyx.com/docs/messaging/messages/receiving-webhooks",
};

const OCCURRED_AT = "2026-12-22T12:00:00.000000Z";
const CONNECTION_ID = "conn_fake_qa_0001";

function event(id, eventType, payload, attempt = 1) {
  return {
    data: {
      record_type: "event",
      event_type: eventType,
      id,
      occurred_at: OCCURRED_AT,
      payload,
    },
    meta: {
      attempt,
      delivered_to: "https://app.example.test/api/telnyx/voice/webhook",
    },
  };
}

function voicePayload(controlId, overrides = {}) {
  return {
    call_control_id: controlId,
    connection_id: CONNECTION_ID,
    call_leg_id: `leg-${controlId}`,
    call_session_id: `session-${controlId}`,
    client_state: null,
    from: "+12025550133",
    to: "+12028675300",
    ...overrides,
  };
}

export const VOICE_WEBHOOK_FIXTURES = [
  {
    name: "call.initiated inbound",
    source: CONTRACT_SOURCES.voiceWebhooks,
    event: event("evt-fixture-initiated", "call.initiated", {
      call_control_id: "v3-fixture-call-1",
      connection_id: CONNECTION_ID,
      call_leg_id: "428c31b6-7af4-4bcb-b7f5-5013ef9657c1",
      call_session_id: "428c31b6-7af4-4bcb-b7f5-5013ef9657c1",
      client_state: null,
      from: "+12025550133",
      to: "+12028675300",
      direction: "incoming",
      state: "parked",
    }),
  },
  {
    name: "call.answered",
    source: CONTRACT_SOURCES.callAnswered,
    event: event("evt-fixture-answered", "call.answered", {
      call_control_id: "v3-fixture-call-1",
      connection_id: CONNECTION_ID,
      call_leg_id: "428c31b6-7af4-4bcb-b7f5-5013ef9657c1",
      call_session_id: "428c31b6-7af4-4bcb-b7f5-5013ef9657c1",
      client_state: null,
      from: "+12025550133",
      to: "+12028675300",
      start_time: OCCURRED_AT,
      state: "answered",
    }),
  },
  {
    name: "call.bridged",
    source: CONTRACT_SOURCES.callBridged,
    event: event("evt-fixture-bridged", "call.bridged", {
      call_control_id: "v3-fixture-call-1",
      connection_id: CONNECTION_ID,
      call_leg_id: "428c31b6-7af4-4bcb-b7f5-5013ef9657c1",
      call_session_id: "428c31b6-7af4-4bcb-b7f5-5013ef9657c1",
      client_state: null,
      from: "+12025550133",
      to: "+12028675300",
    }),
  },
  {
    name: "call.hangup",
    source: CONTRACT_SOURCES.callHangup,
    event: event("evt-fixture-hangup", "call.hangup", {
      call_control_id: "v3-fixture-call-1",
      connection_id: CONNECTION_ID,
      call_leg_id: "428c31b6-7af4-4bcb-b7f5-5013ef9657c1",
      call_session_id: "428c31b6-7af4-4bcb-b7f5-5013ef9657c1",
      client_state: null,
      from: "+12025550133",
      to: "+12028675300",
      start_time: OCCURRED_AT,
      state: "hangup",
      hangup_cause: "call_rejected",
      hangup_source: "caller",
      sip_hangup_cause: "603",
      call_quality_stats: {
        inbound: { jitter_max_variance: "2.74", jitter_packet_count: "0", mos: "4.50", packet_count: "591", skip_packet_count: "9" },
        outbound: { packet_count: "0", skip_packet_count: "0" },
      },
    }),
  },
  {
    name: "call.dtmf.received",
    source: CONTRACT_SOURCES.callDtmfReceived,
    event: event("evt-fixture-dtmf", "call.dtmf.received", {
      call_control_id: "v3-fixture-call-1",
      connection_id: CONNECTION_ID,
      call_leg_id: "428c31b6-7af4-4bcb-b7f5-5013ef9657c1",
      call_session_id: "428c31b6-7af4-4bcb-b7f5-5013ef9657c1",
      client_state: null,
      from: "+12025550133",
      to: "+12028675300",
      digit: "1",
    }),
  },
  {
    name: "call.speak.ended",
    source: CONTRACT_SOURCES.callSpeakEnded,
    event: event("evt-fixture-speak-ended", "call.speak.ended", {
      call_control_id: "v3-fixture-call-1",
      connection_id: CONNECTION_ID,
      call_leg_id: "428c31b6-7af4-4bcb-b7f5-5013ef9657c1",
      call_session_id: "428c31b6-7af4-4bcb-b7f5-5013ef9657c1",
      client_state: null,
      status: "completed",
    }),
  },
  {
    name: "call.gather.ended",
    source: CONTRACT_SOURCES.callGatherEnded,
    event: event("evt-fixture-gather-ended", "call.gather.ended", {
      call_control_id: "v3-fixture-call-1",
      connection_id: CONNECTION_ID,
      call_leg_id: "428c31b6-7af4-4bcb-b7f5-5013ef9657c1",
      call_session_id: "428c31b6-7af4-4bcb-b7f5-5013ef9657c1",
      client_state: null,
      from: "+12025550133",
      to: "+12028675300",
      digits: "1",
      status: "valid",
    }),
  },
  {
    name: "call.machine.detection.ended",
    source: CONTRACT_SOURCES.callMachineDetectionEnded,
    event: event("evt-fixture-machine", "call.machine.detection.ended", {
      call_control_id: "v3-fixture-call-1",
      connection_id: CONNECTION_ID,
      call_leg_id: "428c31b6-7af4-4bcb-b7f5-5013ef9657c1",
      call_session_id: "428c31b6-7af4-4bcb-b7f5-5013ef9657c1",
      client_state: null,
      from: "+12025550133",
      to: "+12028675300",
      result: "human",
    }),
  },
];

export const FAX_WEBHOOK_FIXTURES = [
  {
    name: "fax.queued",
    source: CONTRACT_SOURCES.faxWebhooks,
    event: event("evt-fixture-fax-queued", "fax.queued", {
      call_duration_secs: 50,
      connection_id: CONNECTION_ID,
      direction: "outbound",
      fax_id: "b679398e-8b4c-46bd-8630-6797f1ab5228",
      from: "+12028675300",
      original_media_url: "https://media.telnyx.com/fake-qa/fax-sample.pdf",
      partial_content: true,
      status: "queued",
      to: "+13125550142",
      user_id: "a5b1dfa3-fd2e-4e02-8ea4-000000000000",
    }),
  },
  {
    name: "fax.delivered",
    source: CONTRACT_SOURCES.faxWebhooks,
    event: event("evt-fixture-fax-delivered", "fax.delivered", {
      call_duration_secs: 79,
      connection_id: CONNECTION_ID,
      direction: "outbound",
      fax_id: "c62be5bc-9b13-4b6c-abda-34dd8b541287",
      from: "+12028675300",
      original_media_url: "https://media.telnyx.com/fake-qa/fax-sample.pdf",
      page_count: 1,
      status: "delivered",
      to: "+13125550142",
      user_id: "bdaa1f9f-1018-4156-867d-6c4ac9f556eb",
    }),
  },
  {
    name: "fax.failed",
    source: CONTRACT_SOURCES.faxWebhooks,
    event: event("evt-fixture-fax-failed", "fax.failed", {
      connection_id: CONNECTION_ID,
      direction: "outbound",
      failure_reason: "user_busy",
      fax_id: "f7b303ed-674c-4962-951b-848380510893",
      from: "+12028675300",
      original_media_url: "https://media.telnyx.com/fake-qa/fax-sample.pdf",
      status: "failed",
      to: "+13125550142",
      user_id: "417b0cc2-39e0-4ab9-b116-e56543649aa9",
    }),
  },
];

export const MESSAGING_WEBHOOK_FIXTURES = [
  {
    name: "message.received",
    source: CONTRACT_SOURCES.messagingWebhooks,
    event: event("evt-fixture-message-received", "message.received", {
      completed_at: null,
      cost: { amount: "0.0000", currency: "USD" },
      direction: "inbound",
      encoding: "GSM-7",
      errors: [],
      from: {
        carrier: "Telnyx",
        line_type: "long_code",
        phone_number: "+13125550001",
      },
      id: "84cca175-9755-4859-b67f-4730d7f58aa3",
      media: [],
      messaging_profile_id: "740572b6-099c-44a1-89b9-6c92163bc68d",
      organization_id: "47a530f8-4362-4526-829b-bcee17fd9f7a",
      parts: 1,
      received_at: "2026-12-22T12:00:00.000+00:00",
      record_type: "message",
      sent_at: null,
      tags: [],
      text: "C",
      to: [
        {
          carrier: "Telnyx",
          line_type: "Wireless",
          phone_number: "+12028675300",
          status: "webhook_delivered",
        },
      ],
      type: "SMS",
      valid_until: null,
      webhook_failover_url: null,
      webhook_url: "https://app.example.test/api/telnyx/messaging/webhook",
    }),
  },
  {
    name: "message.sent",
    source: CONTRACT_SOURCES.messagingWebhooks,
    event: event("evt-fixture-message-sent", "message.sent", {
      completed_at: null,
      cost: { amount: "0.0051", currency: "USD" },
      direction: "outbound",
      encoding: "GSM-7",
      errors: [],
      from: { carrier: "Telnyx", line_type: "Wireless", phone_number: "+12028675300" },
      id: "ac012cbf-5e09-46af-a69a-7c0e2d90993c",
      media: [],
      messaging_profile_id: "83d2343b-553f-4c5f-b8c8-fd27004f94bf",
      organization_id: "9d76d591-1b7d-405d-8c64-1320ee070245",
      parts: 1,
      received_at: "2026-12-22T12:00:00.000+00:00",
      record_type: "message",
      sent_at: "2026-12-22T12:00:01.000+00:00",
      text: "Reminder: please check your patient portal.",
      to: [
        {
          carrier: "Telnyx",
          line_type: "Wireless",
          phone_number: "+13125550142",
          status: "sent",
        },
      ],
      type: "SMS",
      valid_until: "2026-12-22T13:00:01.000+00:00",
      webhook_url: "https://app.example.test/api/telnyx/messaging/webhook",
    }),
  },
  {
    name: "message.finalized",
    source: CONTRACT_SOURCES.messagingWebhooks,
    event: event("evt-fixture-message-finalized", "message.finalized", {
      completed_at: "2026-12-22T12:00:02.000+00:00",
      cost: { amount: "0.0051", currency: "USD" },
      direction: "outbound",
      encoding: "GSM-7",
      errors: [],
      from: { carrier: "Telnyx", line_type: "Wireless", phone_number: "+12028675300" },
      id: "ac012cbf-5e09-46af-a69a-7c0e2d90993c",
      media: [],
      messaging_profile_id: "83d2343b-553f-4c5f-b8c8-fd27004f94bf",
      organization_id: "9d76d591-1b7d-405d-8c64-1320ee070245",
      parts: 1,
      received_at: "2026-12-22T12:00:00.000+00:00",
      record_type: "message",
      sent_at: "2026-12-22T12:00:01.000+00:00",
      text: "Reminder: please check your patient portal.",
      to: [
        {
          carrier: "Telnyx",
          line_type: "Wireless",
          phone_number: "+13125550142",
          status: "delivered",
        },
      ],
      type: "SMS",
      valid_until: "2026-12-22T13:00:01.000+00:00",
      webhook_url: "https://app.example.test/api/telnyx/messaging/webhook",
    }),
  },
];

export const ALL_WEBHOOK_FIXTURES = [
  ...VOICE_WEBHOOK_FIXTURES,
  ...FAX_WEBHOOK_FIXTURES,
  ...MESSAGING_WEBHOOK_FIXTURES,
];

export const API_FIXTURES = {
  dial: {
    data: {
      call_control_id: "v3:MdI91X4lWFEs7IgbBEOT9M4AigoY08M0WWZFISt1Yw2axZ_IiE4pqg",
      call_leg_id: "428c31b6-7af4-4bcb-b7f5-5013ef9657c1",
      call_session_id: "428c31b6-7af4-4bcb-b7f5-5013ef9657c1",
      is_alive: true,
      record_type: "call",
    },
  },
  actionResult: { data: { result: "ok" } },
  phoneNumbers: {
    data: [
      {
        id: "num_fake_1",
        record_type: "phone_number",
        phone_number: "+12028675300",
        status: "active",
        connection_id: "conn_fake_qa_0001",
        connection_name: "Fake QA Call Control",
      },
    ],
    meta: { total_pages: 1, total_results: 1, page_number: 1, page_size: 50 },
  },
  activeCalls: { data: [] },
  conference: {
    data: {
      id: "conf_fake_qa_1",
      name: "aicc-fake",
      record_type: "conference",
      call_control_ids: ["v3-fixture-call-1"],
    },
  },
};

// Helper used by the fake server and tests to keep generated payloads aligned
// with the documented fields.
export function fakeVoicePayload(controlId, overrides = {}) {
  return voicePayload(controlId, overrides);
}
