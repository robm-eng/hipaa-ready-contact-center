import test from "node:test";
import assert from "node:assert/strict";
import { createTelnyxClient } from "../lib/telnyx-client.mjs";

test("live bridge posts the customer call_control_id to the agent leg", async () => {
  const calls = [];
  const client = createTelnyxClient({
    env: { TELNYX_API_KEY: "test-key" },
    fetchImpl: async (url, options) => {
      calls.push({ url, body: options.body ? JSON.parse(options.body) : null });
      return new Response(JSON.stringify({ data: { result: "ok" } }), { status: 200 });
    },
  });

  await client.dial({
    connection_id: "conn_1",
    to: "+14155550101",
    from: "+14155550190",
    client_state: "abc",
  });
  await client.bridge("agent-cc", "customer-cc");
  await client.sendDtmf("customer-cc", "5");
  await client.hangup("agent-cc");

  assert.equal(calls[0].url, "https://api.telnyx.com/v2/calls");
  assert.equal(calls[1].url, "https://api.telnyx.com/v2/calls/agent-cc/actions/bridge");
  assert.deepEqual(calls[1].body, { call_control_id: "customer-cc" });
  assert.equal(calls[2].url.endsWith("/actions/send_dtmf"), true);
  assert.equal(calls[3].url.endsWith("/actions/hangup"), true);
});

test("startStreaming posts the streaming_start action with the given body", async () => {
  const calls = [];
  const client = createTelnyxClient({
    env: { TELNYX_API_KEY: "test-key" },
    fetchImpl: async (url, options) => {
      calls.push({ url, method: options.method, body: options.body ? JSON.parse(options.body) : null });
      return new Response(JSON.stringify({ data: { result: "ok" } }), { status: 200 });
    },
  });
  await client.startStreaming("cust-1", {
    stream_url: "wss://relay.example/v1/telnyx/call-1?exp=1&k=abc",
    stream_track: "inbound_track",
    stream_bidirectional_mode: "rtp",
    stream_bidirectional_codec: "PCMU",
    stream_bidirectional_target_legs: "self",
    command_id: "cmd-1",
  });
  assert.equal(calls[0].method, "POST");
  assert.equal(calls[0].url, "https://api.telnyx.com/v2/calls/cust-1/actions/streaming_start");
  assert.deepEqual(calls[0].body, {
    stream_url: "wss://relay.example/v1/telnyx/call-1?exp=1&k=abc",
    stream_track: "inbound_track",
    stream_bidirectional_mode: "rtp",
    stream_bidirectional_codec: "PCMU",
    stream_bidirectional_target_legs: "self",
    command_id: "cmd-1",
  });
});

test("playbackStop posts the playback_stop action for the customer leg", async () => {
  const calls = [];
  const client = createTelnyxClient({
    env: { TELNYX_API_KEY: "test-key" },
    fetchImpl: async (url, options) => {
      calls.push({ url, method: options.method, body: options.body ? JSON.parse(options.body) : null });
      return new Response(JSON.stringify({ data: { result: "ok" } }), { status: 200 });
    },
  });
  await client.playbackStop("cust-9");
  assert.equal(calls[0].method, "POST");
  assert.equal(calls[0].url, "https://api.telnyx.com/v2/calls/cust-9/actions/playback_stop");
  assert.deepEqual(calls[0].body, {});
});

test("fax and messaging clients post to the Telnyx v2 endpoints", async () => {
  const calls = [];
  const client = createTelnyxClient({
    env: { TELNYX_API_KEY: "test-key" },
    fetchImpl: async (url, options) => {
      calls.push({ url, body: options.body ? JSON.parse(options.body) : null });
      return new Response(JSON.stringify({ data: { ok: true } }), { status: 200 });
    },
  });
  await client.sendFax({ connection_id: "fax-app-1", from: "+14155550190", to: "+14155550175", media_url: "https://example.invalid/a.pdf" });
  await client.sendMessage({ from: "+14155550191", to: "+14155550181", text: "sample" });
  assert.equal(calls[0].url, "https://api.telnyx.com/v2/faxes");
  assert.equal(calls[0].body.connection_id, "fax-app-1");
  assert.equal(calls[1].url, "https://api.telnyx.com/v2/messages");
  assert.equal(calls[1].body.text, "sample");
});

test("live gather and conference actions post to the Telnyx v2 endpoints", async () => {
  const calls = [];
  const client = createTelnyxClient({
    env: { TELNYX_API_KEY: "test-key" },
    fetchImpl: async (url, options) => {
      calls.push({ url, body: options.body ? JSON.parse(options.body) : null });
      return new Response(JSON.stringify({ data: { id: "conf-1" } }), { status: 200 });
    },
  });
  await client.gatherUsingSpeak("cc-1", {
    payload: "<speak>Press 1<break time=\"4s\"/>Press 2</speak>",
    payload_type: "ssml",
    valid_digits: "1234",
    timeout_millis: 8000,
    maximum_tries: 1,
    minimum_digits: 1,
    maximum_digits: 1,
    inter_digit_timeout_millis: 1500,
    command_id: "cmd-1",
  });
  await client.createConference({ call_control_id: "cc-agent", name: "aicc-call", command_id: "c1" });
  await client.joinConference("conf-1", { call_control_id: "cc-customer", command_id: "c2" });
  await client.holdConference("conf-1", ["cc-customer"]);
  await client.muteConference("conf-1", ["cc-agent"]);
  assert.equal(calls[0].url, "https://api.telnyx.com/v2/calls/cc-1/actions/gather_using_speak");
  assert.equal(calls[0].body.payload_type, "ssml");
  assert.equal(calls[0].body.valid_digits, "1234");
  assert.equal(calls[0].body.maximum_tries, 1);
  assert.equal(calls[0].body.maximum_digits, 1);
  assert.equal(calls[1].url, "https://api.telnyx.com/v2/conferences");
  assert.equal(calls[2].url, "https://api.telnyx.com/v2/conferences/conf-1/actions/join");
  assert.deepEqual(calls[3].body, { call_control_ids: ["cc-customer"] });
  assert.equal(calls[4].url, "https://api.telnyx.com/v2/conferences/conf-1/actions/mute");
});

test("fax media download refuses non-Telnyx hosts", async () => {
  const client = createTelnyxClient({
    env: { TELNYX_API_KEY: "test-key" },
    fetchImpl: async () => new Response("nope", { status: 200 }),
  });
  await assert.rejects(() => client.downloadMedia("https://evil.example/fax.pdf"));
});
