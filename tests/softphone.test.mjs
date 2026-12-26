import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import http from "node:http";
import {
  BROWSER_TOKEN_TTL_SECONDS,
  TELNYX_STREAM_TTL_SECONDS,
  softphoneConfig,
  softphoneEnabled,
  telnyxStreamAddress,
  verifyTelnyxStreamSignature,
  browserRoomUrl,
  controlRoomUrl,
  mintBrowserToken,
  verifyBrowserToken,
  signRelayRequest,
  verifyRelayRequestSignature,
  parseRelayEventBody,
  RELAY_EVENT_TYPES,
  sendRelayControl,
  relayRoomStats,
} from "../lib/softphone.mjs";
import { createTelnyxClient } from "../lib/telnyx-client.mjs";

const SECRET = "test-relay-secret-for-unit-tests-only";

test("softphone config is enabled only with relay url and secret, off with SOFTPHONE=0", () => {
  assert.equal(softphoneConfig({}).enabled, false);
  assert.equal(softphoneConfig({ SOFTPHONE_RELAY_URL: "https://relay.example" }).enabled, false);
  assert.equal(softphoneConfig({ SOFTPHONE_RELAY_SECRET: SECRET }).enabled, false);
  const on = softphoneConfig({ SOFTPHONE_RELAY_URL: "https://relay.example/", SOFTPHONE_RELAY_SECRET: SECRET });
  assert.equal(on.enabled, true);
  assert.equal(on.relayUrl, "https://relay.example");
  assert.equal(softphoneEnabled({ SOFTPHONE_RELAY_URL: "https://relay.example", SOFTPHONE_RELAY_SECRET: SECRET, SOFTPHONE: "0" }), false);
});

test("invalid relay url refuses with plain-language setup message, not the env name", async () => {
  const { BROWSER_CALLING_NOT_SETUP_MESSAGE } = await import("../lib/refusal-messages.mjs");
  assert.throws(
    () => browserRoomUrl({ relayUrl: "relay.example.com", room: "call-1" }),
    (error) =>
      error.status === 503 &&
      error.code === "SOFTPHONE_NOT_CONFIGURED" &&
      error.message === BROWSER_CALLING_NOT_SETUP_MESSAGE,
  );
  assert.throws(
    () => controlRoomUrl({ relayUrl: "not a url", room: "call-1" }),
    (error) =>
      error.status === 503 &&
      error.code === "SOFTPHONE_NOT_CONFIGURED" &&
      !String(error.message).includes("SOFTPHONE_RELAY_URL") &&
      !String(error.message).includes("CENTER_RELAY_URL"),
  );
});

test("browser token round trip and refusals", () => {
  const nowMs = Date.now();
  const token = mintBrowserToken({ secret: SECRET, room: "call-1", user: "agent-1", name: "Maya", tab: "tab-a", nowMs });
  const ok = verifyBrowserToken(token, { secret: SECRET, room: "call-1", nowMs });
  assert.equal(ok.ok, true);
  assert.equal(ok.payload.room, "call-1");
  assert.equal(ok.payload.user, "agent-1");
  assert.equal(ok.payload.name, "Maya");
  assert.equal(ok.payload.tab, "tab-a");
  assert.equal(ok.payload.exp, Math.floor(nowMs / 1000) + BROWSER_TOKEN_TTL_SECONDS);
  assert.ok(ok.payload.jti);

  assert.equal(verifyBrowserToken(token, { secret: "wrong", room: "call-1", nowMs }).reason, "invalid_signature");
  assert.equal(verifyBrowserToken("", { secret: SECRET, nowMs }).reason, "missing_token");
  assert.equal(verifyBrowserToken("abc", { secret: SECRET, nowMs }).reason, "invalid_token");
  const tampered = `${token.split(".")[0]}.xxxx`;
  assert.equal(verifyBrowserToken(tampered, { secret: SECRET, nowMs }).reason, "invalid_signature");
  assert.equal(verifyBrowserToken(token, { secret: SECRET, room: "call-2", nowMs }).reason, "room_mismatch");
  assert.equal(verifyBrowserToken(token, { secret: SECRET, room: "call-1", nowMs: nowMs + (BROWSER_TOKEN_TTL_SECONDS + 1) * 1000 }).reason, "expired");
  assert.equal(verifyBrowserToken(token, { secret: "", room: "call-1", nowMs }).reason, "not_configured");
  assert.throws(() => mintBrowserToken({ secret: "", room: "r", user: "u" }), /not set up/);
});

test("browser token carries renew and listenOnly flags only when true and validates them", () => {
  const nowMs = 1_700_000_000_000;
  const plain = verifyBrowserToken(
    mintBrowserToken({ secret: SECRET, room: "r", user: "u", nowMs }),
    { secret: SECRET, nowMs },
  );
  assert.equal(plain.ok, true);
  assert.equal("renew" in plain.payload, false);
  assert.equal("listenOnly" in plain.payload, false);

  const renew = verifyBrowserToken(
    mintBrowserToken({ secret: SECRET, room: "r", user: "u", nowMs, renew: true }),
    { secret: SECRET, nowMs },
  );
  assert.equal(renew.ok, true);
  assert.equal(renew.payload.renew, true);
  assert.equal("listenOnly" in renew.payload, false);

  const listen = verifyBrowserToken(
    mintBrowserToken({ secret: SECRET, room: "r", user: "u", nowMs, listenOnly: true }),
    { secret: SECRET, nowMs },
  );
  assert.equal(listen.ok, true);
  assert.equal(listen.payload.listenOnly, true);
  assert.equal("renew" in listen.payload, false);

  const both = verifyBrowserToken(
    mintBrowserToken({ secret: SECRET, room: "r", user: "u", nowMs, renew: true, listenOnly: true }),
    { secret: SECRET, nowMs },
  );
  assert.equal(both.ok, true);
  assert.equal(both.payload.renew, true);
  assert.equal(both.payload.listenOnly, true);

  const notTrue = verifyBrowserToken(
    mintBrowserToken({ secret: SECRET, room: "r", user: "u", nowMs, renew: "yes", listenOnly: 1 }),
    { secret: SECRET, nowMs },
  );
  assert.equal(notTrue.ok, true);
  assert.equal("renew" in notTrue.payload, false);
  assert.equal("listenOnly" in notTrue.payload, false);

  const sign = (payload) => {
    const first = Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
    const sig = crypto.createHmac("sha256", SECRET).update(`browser|${first}`).digest("base64url");
    return `${first}.${sig}`;
  };
  const base = {
    room: "r",
    user: "u",
    name: "u",
    tab: "",
    exp: Math.floor(nowMs / 1000) + 60,
    jti: "j1",
  };
  for (const bad of [
    { ...base, renew: "true" },
    { ...base, renew: 1 },
    { ...base, renew: null },
    { ...base, listenOnly: "yes" },
    { ...base, listenOnly: 0 },
    { ...base, listenOnly: null },
  ]) {
    const checked = verifyBrowserToken(sign(bad), { secret: SECRET, nowMs });
    assert.equal(checked.ok, false);
    assert.equal(checked.reason, "invalid_token");
  }
  for (const good of [{ ...base, renew: false }, { ...base, listenOnly: false }]) {
    assert.equal(verifyBrowserToken(sign(good), { secret: SECRET, nowMs }).ok, true);
  }
});

test("relay control request signature checks missing, bad, stale and ok", () => {
  const nowMs = 1_700_000_000_000;
  const nowSeconds = Math.floor(nowMs / 1000);
  const rawBody = JSON.stringify({ v: 1, talk: ["a"], consult: [], listen: [], hold: false, end: false });
  const headers = signRelayRequest({ secret: SECRET, timestamp: nowSeconds, rawBody });
  assert.equal(verifyRelayRequestSignature({ secret: SECRET, timestamp: headers["x-cc-ts"], signature: headers["x-cc-sig"], rawBody, nowMs }).ok, true);
  assert.equal(verifyRelayRequestSignature({ secret: SECRET, timestamp: "", signature: "", rawBody, nowMs }).reason, "missing_signature");
  assert.equal(verifyRelayRequestSignature({ secret: SECRET, timestamp: headers["x-cc-ts"], signature: "bad", rawBody, nowMs }).reason, "invalid_signature");
  assert.equal(verifyRelayRequestSignature({ secret: SECRET, timestamp: headers["x-cc-ts"], signature: headers["x-cc-sig"], rawBody: "{}", nowMs }).reason, "invalid_signature");
  assert.equal(verifyRelayRequestSignature({ secret: SECRET, timestamp: nowSeconds - 61, signature: signRelayRequest({ secret: SECRET, timestamp: nowSeconds - 61, rawBody })["x-cc-sig"], rawBody, nowMs }).reason, "stale_timestamp");
  assert.equal(verifyRelayRequestSignature({ secret: SECRET, timestamp: nowSeconds - 60, signature: signRelayRequest({ secret: SECRET, timestamp: nowSeconds - 60, rawBody })["x-cc-sig"], rawBody, nowMs }).ok, true);
  assert.equal(verifyRelayRequestSignature({ secret: SECRET, timestamp: "abc", signature: "x", rawBody, nowMs }).reason, "bad_timestamp");
  assert.equal(verifyRelayRequestSignature({ secret: "", timestamp: headers["x-cc-ts"], signature: headers["x-cc-sig"], rawBody, nowMs }).reason, "not_configured");
});

test("telnyx stream address has 5 hour exp and hmac, and Ed25519 signature verifies", () => {
  const nowMs = 1_700_000_000_000;
  const url = telnyxStreamAddress({ relayUrl: "https://relay.example", secret: SECRET, room: "call 9", nowMs });
  const parsed = new URL(url);
  assert.equal(parsed.protocol, "wss:");
  assert.equal(parsed.origin, "wss://relay.example");
  assert.equal(parsed.pathname, "/v1/telnyx/call%209");
  const exp = Math.floor(nowMs / 1000) + TELNYX_STREAM_TTL_SECONDS;
  assert.equal(parsed.searchParams.get("exp"), String(exp));
  const expectedKey = crypto.createHmac("sha256", SECRET).update(`telnyx|call 9|${exp}`).digest("hex");
  assert.equal(parsed.searchParams.get("k"), expectedKey);

  const { publicKey, privateKey } = crypto.generateKeyPairSync("ed25519");
  const publicRaw = publicKey.export({ format: "der", type: "spki" }).subarray(-32).toString("base64");
  const ts = Math.floor(nowMs / 1000);
  const sig = crypto.sign(null, Buffer.from(`${ts}|${url}`), privateKey).toString("base64");
  assert.equal(verifyTelnyxStreamSignature({ publicKey: publicRaw, signature: sig, timestamp: ts, streamUrl: url, nowSeconds: ts }).ok, true);
  assert.equal(verifyTelnyxStreamSignature({ publicKey: publicRaw, signature: sig, timestamp: ts, streamUrl: `${url}x`, nowSeconds: ts }).ok, false);
  assert.equal(verifyTelnyxStreamSignature({ publicKey: publicRaw, signature: sig, timestamp: ts, streamUrl: url, nowSeconds: ts + 301 }).reason, "stale_timestamp");
  assert.equal(verifyTelnyxStreamSignature({ publicKey: publicRaw, signature: "", timestamp: ts, streamUrl: url, nowSeconds: ts }).ok, false);
});

test("room urls map wss to https control and back", () => {
  assert.equal(browserRoomUrl({ relayUrl: "https://relay.example", room: "r1" }), "wss://relay.example/v1/browser/r1");
  assert.equal(controlRoomUrl({ relayUrl: "wss://relay.example/", room: "r1" }), "https://relay.example/v1/rooms/r1/control");
  assert.throws(() => browserRoomUrl({ relayUrl: "", room: "r1" }), /not set up/);
});

test("parseRelayEventBody accepts valid bodies and rejects bad ones", () => {
  const good = parseRelayEventBody(JSON.stringify({ id: "e1", room: "r1", event: "telnyx_connected", user: null, at: 123 }));
  assert.equal(good.ok, true);
  assert.deepEqual(good.event, { id: "e1", room: "r1", event: "telnyx_connected", user: null, at: 123 });
  assert.equal(parseRelayEventBody("not json").ok, false);
  assert.equal(parseRelayEventBody("[]").ok, false);
  assert.equal(parseRelayEventBody("null").ok, false);
  assert.equal(parseRelayEventBody(JSON.stringify({ id: "", room: "r", event: "telnyx_connected" })).reason, "invalid_id");
  assert.equal(parseRelayEventBody(JSON.stringify({ id: "e", room: "", event: "telnyx_connected" })).reason, "invalid_room");
  assert.equal(parseRelayEventBody(JSON.stringify({ id: "e", room: "r", event: "bogus" })).reason, "invalid_event");
  assert.equal(parseRelayEventBody(JSON.stringify({ id: "x".repeat(161), room: "r", event: "telnyx_connected" })).ok, false);
  assert.deepEqual(
    [...RELAY_EVENT_TYPES].sort(),
    [
      "confirm_timeout",
      "dtmf",
      "first_staff_frame",
      "outside_sound",
      "say_done",
      "staff_connected",
      "staff_lost",
      "telnyx_connected",
      "telnyx_lost",
      "user_live",
    ],
  );
  for (const event of RELAY_EVENT_TYPES) {
    assert.equal(parseRelayEventBody(JSON.stringify({ id: "e", room: "r", event })).ok, true);
  }
});

test("parseRelayEventBody keeps every extra event field", () => {
  const sayDone = parseRelayEventBody(
    JSON.stringify({
      id: "e1",
      room: "r1",
      event: "say_done",
      user: null,
      at: 123,
      socket: "sock-1",
      v: 7,
      say_id: "say-2",
      reason: "ended",
      clips: ["number_2", "offer"],
    }),
  );
  assert.equal(sayDone.ok, true);
  assert.deepEqual(sayDone.event, {
    id: "e1",
    room: "r1",
    event: "say_done",
    user: null,
    at: 123,
    socket: "sock-1",
    v: 7,
    say_id: "say-2",
    reason: "ended",
    clips: ["number_2", "offer"],
  });

  const dtmf = parseRelayEventBody(
    JSON.stringify({ id: "e2", room: "r1", event: "dtmf", user: "u1", at: 124, digit: "1" }),
  );
  assert.equal(dtmf.ok, true);
  assert.deepEqual(dtmf.event, {
    id: "e2",
    room: "r1",
    event: "dtmf",
    user: "u1",
    at: 124,
    digit: "1",
  });
});

test("sendRelayControl posts signed control bodies in order to the relay", async () => {
  const received = [];
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const rawBody = Buffer.concat(chunks).toString("utf8");
      const check = verifyRelayRequestSignature({
        secret: SECRET,
        timestamp: req.headers["x-cc-ts"],
        signature: req.headers["x-cc-sig"],
        rawBody,
      });
      received.push({ url: req.url, method: req.method, check, body: JSON.parse(rawBody) });
      if (!check.ok) {
        res.writeHead(401).end("bad sig");
        return;
      }
      res.writeHead(200, { "content-type": "application/json" }).end("{\"ok\":true}");
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  const env = { SOFTPHONE_RELAY_URL: `http://127.0.0.1:${port}`, SOFTPHONE_RELAY_SECRET: SECRET };
  try {
    await Promise.all([
      sendRelayControl({ room: "room-a", body: { v: 1, talk: ["a"], consult: [], listen: [], hold: false, end: false }, env }),
      sendRelayControl({ room: "room-a", body: { v: 2, talk: [], consult: [], listen: [], hold: false, end: true }, env }),
    ]);
    assert.equal(received.length, 2);
    assert.equal(received[0].url, "/v1/rooms/room-a/control");
    assert.equal(received[0].method, "POST");
    assert.ok(received.every((r) => r.check.ok));
    assert.deepEqual(received.map((r) => r.body.v), [1, 2]);
    assert.equal(received[1].body.end, true);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test("sendRelayControl throws 503-like not configured and 502 on relay failure", async () => {
  await assert.rejects(
    sendRelayControl({ room: "r", body: { v: 1 }, env: {} }),
    (error) => error.code === "SOFTPHONE_NOT_CONFIGURED" && error.status === 503,
  );
  let hits = 0;
  const failing = async () => {
    hits += 1;
    return { ok: false, status: 500 };
  };
  await assert.rejects(
    sendRelayControl({
      room: "room-fail",
      body: { v: 9 },
      env: { SOFTPHONE_RELAY_URL: "https://relay.example", SOFTPHONE_RELAY_SECRET: SECRET },
      fetchImpl: failing,
    }),
    (error) => error.code === "RELAY_CONTROL_FAILED" && error.status === 502,
  );
  assert.equal(hits, 2, "one immediate retry");
});

test("relayRoomStats sends a signed GET to the room stats address", async () => {
  const seen = [];
  const server = http.createServer((req, res) => {
    const check = verifyRelayRequestSignature({
      secret: SECRET,
      timestamp: req.headers["x-cc-ts"],
      signature: req.headers["x-cc-sig"],
      rawBody: "",
    });
    seen.push({ url: req.url, method: req.method, check });
    if (!check.ok) {
      res.writeHead(401).end();
      return;
    }
    res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ telnyxConnected: true }));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  const env = { SOFTPHONE_RELAY_URL: `http://127.0.0.1:${port}`, SOFTPHONE_RELAY_SECRET: SECRET };
  try {
    const stats = await relayRoomStats({ room: "room-one", env, timeoutMs: 1000 });
    assert.deepEqual(stats, { telnyxConnected: true });
    assert.equal(seen.length, 1);
    assert.equal(seen[0].url, "/v1/rooms/room-one/stats");
    assert.equal(seen[0].method, "GET");
    assert.ok(seen[0].check.ok, "signature covers timestamp and empty body");
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test("relayRoomStats throws 502 on relay error and times out within the limit", async () => {
  const env = { SOFTPHONE_RELAY_URL: "https://relay.example", SOFTPHONE_RELAY_SECRET: SECRET };
  await assert.rejects(
    relayRoomStats({
      room: "room-fail",
      env,
      fetchImpl: async () => ({ ok: false, status: 500 }),
    }),
    (error) => error.code === "RELAY_STATS_FAILED" && error.status === 502,
  );
  const slowFetch = (_url, options) =>
    new Promise((_resolve, reject) => {
      options.signal.addEventListener("abort", () => reject(options.signal.reason));
    });
  await assert.rejects(
    relayRoomStats({ room: "room-slow", env, fetchImpl: slowFetch, timeoutMs: 30 }),
    (error) => error?.name === "TimeoutError" || error?.name === "AbortError",
  );
});

test("startStreaming aborts after its time limit with a timeout error", async () => {
  let sawSignal = false;
  const client = createTelnyxClient({
    env: { TELNYX_API_KEY: "test-key" },
    streamingStartTimeoutMs: 35,
    fetchImpl: (_url, options) => {
      sawSignal = Boolean(options.signal);
      return new Promise((_resolve, reject) => {
        options.signal.addEventListener("abort", () => reject(options.signal.reason));
      });
    },
  });
  const started = Date.now();
  await assert.rejects(
    () => client.startStreaming("cc-timeout", { stream_url: "wss://relay.example/v1/telnyx/r" }),
    (error) => error.code === "TELNYX_TIMEOUT" && error.status === 504 && /timed out/.test(error.message),
  );
  assert.equal(sawSignal, true);
  assert.ok(Date.now() - started >= 25, "waited for the timeout instead of failing at once");
});
