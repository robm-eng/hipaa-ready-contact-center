import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { parseManifest } from "../tests/helpers/env-scan.mjs";
import {
  CENTER_RELAY_URL_ENV,
  COPY_ALLOWED_NUMBERS_ENV,
  COPY_OF_LIVE_ENV,
  COPY_RECORDING_BUCKET_ENV,
  COPY_LIMIT_DEFAULTS,
  LIVE_LINE,
  LIVE_RELAY_URL,
  LIVE_SITE_URL,
  LIVE_SQLDB_ID,
  assertCopyStart,
  copyAllowedNumbers,
  copyDatabaseProblems,
  copyDestinationRefusal,
  copyInboundRefusal,
  copyLimits,
  copyOfLive,
  copyRecordingAllowed,
  copyRequestRefusal,
  copyStartProblems,
  copyUsageFromRecords,
  isLiveAddress,
  relayUrlFromEnv,
  relayUrlSource,
} from "../lib/copy-guard.mjs";
import { softphoneConfig } from "../lib/softphone.mjs";
import { createTelnyxClient } from "../lib/telnyx-client.mjs";
import { executeSavedCommand } from "../lib/center/execute.mjs";
import { dispatchTelnyxCommand } from "../lib/center/telnyx-commands.mjs";
import { siteConfigHealth, copyVoiceAppHealth, voiceAppCheck } from "../app/health/route.js";

const COPY_NUMBER = "+12028675303";
const TEST_CALLER = "+12028675302";
const OTHER_NUMBER = "+15551234567";

function copyEnv(extra = {}) {
  return {
    [COPY_OF_LIVE_ENV]: "1",
    APP_PUBLIC_URL: "https://copy-site.example.test",
    CENTER_URL: "https://copy-relay.example.test",
    [CENTER_RELAY_URL_ENV]: "https://copy-relay.example.test",
    SOFTPHONE_RELAY_SECRET: "test-secret",
    [COPY_ALLOWED_NUMBERS_ENV]: `${COPY_NUMBER},${TEST_CALLER}`,
    COPY_MAX_CALLS: "30",
    COPY_MAX_DOLLARS: "12",
    COPY_MAX_CONCURRENT: "4",
    COPY_MAX_CALL_MINUTES: "5",
    COPY_VERSION: "1",
    CC_PERSON_LOGIN: "1",
    ...extra,
  };
}

test("relay address prefers CENTER_RELAY_URL and falls back to SOFTPHONE_RELAY_URL", () => {
  const env = copyEnv({ SOFTPHONE_RELAY_URL: LIVE_RELAY_URL });
  assert.equal(relayUrlFromEnv(env), "https://copy-relay.example.test");
  assert.equal(relayUrlSource(env), CENTER_RELAY_URL_ENV);
  assert.equal(copyOfLive(env), true);
  assert.equal(
    relayUrlFromEnv({ SOFTPHONE_RELAY_URL: "https://fallback.example.test/" }),
    "https://fallback.example.test",
  );
  assert.equal(relayUrlSource({ SOFTPHONE_RELAY_URL: "https://fallback.example.test" }), "SOFTPHONE_RELAY_URL");
  const config = softphoneConfig(env);
  assert.equal(config.relayUrl, "https://copy-relay.example.test");
  assert.equal(config.relayUrlSource, CENTER_RELAY_URL_ENV);
  assert.equal(config.configured, true);
  assert.equal(config.refused, false);
});

test("copy start refuses live relay or site addresses, missing settings and live rows", () => {
  assert.deepEqual(copyStartProblems({ env: copyEnv({ SOFTPHONE_RELAY_URL: LIVE_RELAY_URL }) }), []);
  assert.equal(softphoneConfig(copyEnv({ SOFTPHONE_RELAY_URL: LIVE_RELAY_URL })).refused, false);
  // The effective relay is live -> refused.
  const livePreferred = copyEnv({ [CENTER_RELAY_URL_ENV]: LIVE_RELAY_URL });
  assert.equal(softphoneConfig(livePreferred).refused, true);
  assert.ok(copyStartProblems({ env: livePreferred }).some((p) => p.code === "COPY_LIVE_ADDRESS"));
  // Fallback live with no CENTER_RELAY_URL -> refused.
  const fallbackLive = {
    [COPY_OF_LIVE_ENV]: "1",
    APP_PUBLIC_URL: "https://copy-site.example.test",
    CENTER_URL: "https://copy-relay.example.test",
    SOFTPHONE_RELAY_URL: LIVE_RELAY_URL,
    [COPY_ALLOWED_NUMBERS_ENV]: `${COPY_NUMBER},${TEST_CALLER}`,
  };
  assert.equal(softphoneConfig(fallbackLive).refused, true);
  assert.ok(copyStartProblems({ env: fallbackLive }).some((p) => p.code === "COPY_LIVE_ADDRESS"));
  // Live site / center addresses -> refused.
  assert.ok(
    copyStartProblems({ env: copyEnv({ APP_PUBLIC_URL: LIVE_SITE_URL }) }).some(
      (p) => p.code === "COPY_LIVE_ADDRESS",
    ),
  );
  assert.ok(
    copyStartProblems({ env: copyEnv({ CENTER_URL: LIVE_SITE_URL }) }).some(
      (p) => p.code === "COPY_LIVE_ADDRESS",
    ),
  );
  assert.equal(isLiveAddress(LIVE_SITE_URL), true);
  assert.equal(isLiveAddress("https://copy-site.example.test"), false);
  // Missing relay / allowed numbers -> problems; assertCopyStart throws.
  const missingRelay = copyEnv({ [CENTER_RELAY_URL_ENV]: "" });
  assert.ok(copyStartProblems({ env: missingRelay }).some((p) => p.code === "COPY_RELAY_MISSING"));
  const missingAllowed = copyEnv({ [COPY_ALLOWED_NUMBERS_ENV]: "" });
  assert.ok(
    copyStartProblems({ env: missingAllowed }).some((p) => p.code === "COPY_ALLOWED_NUMBERS_MISSING"),
  );
  assert.throws(() => assertCopyStart({ env: livePreferred }), (error) => error.code === "COPY_LIVE_ADDRESS");
  // Live database rows in the Center store or history rows -> refused.
  const liveRecords = {
    "settings:main": { fromNumber: LIVE_LINE },
    "call:1": { id: "1", state: "ended" },
  };
  assert.ok(copyStartProblems({ env: copyEnv(), records: liveRecords }).some((p) => p.code === "COPY_LIVE_DB_ROWS"));
  assert.ok(
    copyStartProblems({ env: copyEnv(), rows: [{ detail: `conn ${LIVE_SQLDB_ID}` }] }).some(
      (p) => p.code === "COPY_LIVE_DB_ROWS",
    ),
  );
  // Recording stays off unless the copy has its own bucket.
  assert.equal(copyRecordingAllowed(copyEnv()), false);
  assert.equal(copyRecordingAllowed(copyEnv({ [COPY_RECORDING_BUCKET_ENV]: "copy-own-bucket" })), true);
  assert.equal(copyRecordingAllowed(copyEnv({ [COPY_RECORDING_BUCKET_ENV]: "cc-recordings-example" })), false);
  assert.ok(
    copyStartProblems({ env: copyEnv({ CC_FEATURE_RECORDING: "1" }) }).some(
      (p) => p.code === "COPY_RECORDING",
    ),
  );
  assert.ok(
    copyStartProblems({ env: copyEnv({ CC_RECORDING_BUCKET: "cc-recordings-example" }) }).some(
      (p) => p.code === "COPY_RECORDING",
    ),
  );
});

test("copy health names missing settings and copy problems without values", () => {
  const health = siteConfigHealth(copyEnv({ CENTER_SECRET: "x", CC_SESSION_SECRET: "", CC_OPERATOR_PASSWORD: "" }));
  assert.equal(health.ok, false);
  assert.ok(health.missing.includes("CENTER_SECRET"));
  assert.ok(health.missing.includes("CC_SESSION_SECRET"));
  assert.equal(health.copy.ofLive, true);
  assert.equal(health.copy.allowedNumbers, 2);
  const notCopy = siteConfigHealth({ APP_PUBLIC_URL: LIVE_SITE_URL, SOFTPHONE_RELAY_URL: LIVE_RELAY_URL, CENTER_URL: LIVE_SITE_URL });
  assert.equal(notCopy.copy.ofLive, false);
});

test("copy database scan finds live rows through query", async () => {
  const copy = copyEnv();
  const empty = await copyDatabaseProblems({
    env: copy,
    query: async () => [],
  });
  assert.deepEqual(empty, []);
  const live = await copyDatabaseProblems({
    env: copy,
    query: async (sqlText) => {
      if (sqlText.includes("call_history")) return [{ call_data: JSON.stringify({ caller_number: LIVE_LINE }) }];
      return [];
    },
  });
  assert.equal(live[0].code, "COPY_LIVE_DB_ROWS");
});

test("copy accepts only allowed numbers on every outbound path and refuses the live line", () => {
  const env = copyEnv({ [COPY_ALLOWED_NUMBERS_ENV]: `${COPY_NUMBER},${TEST_CALLER},${LIVE_LINE}` });
  assert.deepEqual(copyAllowedNumbers(env), [COPY_NUMBER, TEST_CALLER]);
  assert.ok(copyStartProblems({ env }).some((p) => p.code === "COPY_LIVE_LINE"));
  assert.equal(copyDestinationRefusal(COPY_NUMBER, { env, kind: "dial" }), null);
  assert.equal(copyDestinationRefusal(TEST_CALLER, { env, kind: "transfer" }), null);
  assert.equal(copyDestinationRefusal(OTHER_NUMBER, { env, kind: "dial" }).code, "COPY_NUMBER_NOT_ALLOWED");
  assert.equal(copyDestinationRefusal(LIVE_LINE, { env, kind: "dial" }).code, "COPY_LIVE_LINE");
  // Inbound from/to must both be allowed.
  assert.equal(copyInboundRefusal({ env, from: TEST_CALLER, to: COPY_NUMBER }), null);
  assert.equal(copyInboundRefusal({ env, from: OTHER_NUMBER, to: COPY_NUMBER }).code, "COPY_NUMBER_NOT_ALLOWED");
  assert.equal(copyInboundRefusal({ env, from: TEST_CALLER, to: OTHER_NUMBER }).code, "COPY_NUMBER_NOT_ALLOWED");
  assert.equal(copyInboundRefusal({ env, from: LIVE_LINE, to: COPY_NUMBER }).code, "COPY_LIVE_LINE");
  // Direct HTTP request choke point.
  const request = (method, path, body) => copyRequestRefusal({ method, path, body, env });
  assert.equal(request("POST", "/calls", { to: TEST_CALLER, from: COPY_NUMBER }), null);
  assert.equal(request("POST", "/calls", { to: OTHER_NUMBER, from: COPY_NUMBER }).code, "COPY_NUMBER_NOT_ALLOWED");
  assert.equal(request("POST", "/calls", { to: TEST_CALLER, from: OTHER_NUMBER }).code, "COPY_NUMBER_NOT_ALLOWED");
  assert.equal(request("POST", "/calls/cc1/actions/transfer", { to: OTHER_NUMBER }).code, "COPY_NUMBER_NOT_ALLOWED");
  assert.equal(request("POST", "/calls/cc1/actions/transfer", { to: TEST_CALLER }), null);
  assert.equal(request("POST", "/messages", { to: OTHER_NUMBER, from: COPY_NUMBER }).code, "COPY_NUMBER_NOT_ALLOWED");
  assert.equal(request("POST", "/messages", { to: LIVE_LINE, from: COPY_NUMBER }).code, "COPY_LIVE_LINE");
  assert.equal(request("POST", "/messages", { to: TEST_CALLER, from: COPY_NUMBER }), null);
  assert.equal(request("POST", "/faxes", { to: OTHER_NUMBER, from: COPY_NUMBER }).code, "COPY_NUMBER_NOT_ALLOWED");
  assert.equal(request("POST", "/faxes", { to: TEST_CALLER, from: COPY_NUMBER }), null);
  assert.equal(request("POST", "/calls/cc1/actions/record_start", {}).code, "COPY_RECORDING_OFF");
  assert.equal(
    copyRequestRefusal({
      method: "POST",
      path: "/calls/cc1/actions/record_start",
      body: {},
      env: copyEnv({ [COPY_RECORDING_BUCKET_ENV]: "copy-own-bucket" }),
    }),
    null,
  );
  assert.equal(request("PATCH", "/phone_numbers/123", {}).code, "COPY_ACCOUNT_ACTION_OFF");
  assert.equal(request("POST", "/credential_connections", {}).code, "COPY_ACCOUNT_ACTION_OFF");
  assert.equal(request("POST", "/conferences", {}), null);
  // Not a copy: checks return null.
  assert.equal(copyDestinationRefusal(OTHER_NUMBER, { env: { COPY_OF_LIVE: "0" } }), null);
});

test("telnyx client refuses dial, transfer, message and fax to other numbers before fetch", async () => {
  const requests = [];
  const fetchImpl = async (url, init) => {
    requests.push({ url, method: init?.method });
    return new Response(JSON.stringify({ data: { id: "ok" } }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  };
  const env = copyEnv({ TELNYX_API_KEY: "test-key" });
  const client = createTelnyxClient({ env, fetchImpl });
  await assert.rejects(client.dial({ to: OTHER_NUMBER, from: COPY_NUMBER }), { code: "COPY_NUMBER_NOT_ALLOWED" });
  await assert.rejects(client.transfer("cc1", { to: OTHER_NUMBER }), { code: "COPY_NUMBER_NOT_ALLOWED" });
  await assert.rejects(client.sendMessage({ to: OTHER_NUMBER, from: COPY_NUMBER }), { code: "COPY_NUMBER_NOT_ALLOWED" });
  await assert.rejects(client.sendFax({ to: OTHER_NUMBER, from: COPY_NUMBER }), { code: "COPY_NUMBER_NOT_ALLOWED" });
  assert.equal(requests.length, 0);
  const result = await client.dial({ to: TEST_CALLER, from: COPY_NUMBER });
  assert.equal(result.data.id, "ok");
  assert.equal(requests.length, 1);
});

test("Center execute refuses dial commands (outbound, transfer outside, callback) to other numbers", async () => {
  const env = copyEnv();
  let dispatched = 0;
  const client = {
    dial: async () => {
      dispatched += 1;
      return { data: { call_control_id: "cc1" } };
    },
  };
  const deps = {
    env,
    client,
    settings: { connectionId: "conn1", fromNumber: COPY_NUMBER },
    now: 1,
  };
  for (const params of [
    { type: "dial", sessionId: "c1", to: OTHER_NUMBER, role: "customer" },
    { type: "dial", sessionId: "c2", to: OTHER_NUMBER, role: "outside" },
    { type: "dial", sessionId: "c3", to: OTHER_NUMBER, role: "customer", callbackId: "cb1" },
    { type: "dial", sessionId: "c4", to: LIVE_LINE, role: "customer" },
  ]) {
    await assert.rejects(
      executeSavedCommand({ kind: "command", commandId: "cmd", params }, deps),
      (error) =>
        error.code === "COPY_NUMBER_NOT_ALLOWED" || error.code === "COPY_LIVE_LINE",
    );
  }
  assert.equal(dispatched, 0);
});

test("copy limits cap at 30 calls, 12 dollars, 4 at once and 5 minutes and refuse the next call", () => {
  const env = copyEnv({
    COPY_MAX_CALLS: "99",
    COPY_MAX_DOLLARS: "99",
    COPY_MAX_CONCURRENT: "99",
    COPY_MAX_CALL_MINUTES: "99",
  });
  assert.deepEqual(copyLimits(env), {
    maxCalls: 30,
    maxDollars: 12,
    maxConcurrent: 4,
    maxCallMinutes: 5,
    version: "1",
  });
  const defaults = copyLimits({});
  assert.equal(defaults.maxCalls, COPY_LIMIT_DEFAULTS.maxCalls);
  const base = copyEnv();
  const makeRecords = (count, extra = {}) => {
    const records = {};
    for (let i = 0; i < count; i += 1) {
      records[`call:c${i}`] = {
        id: `c${i}`,
        copy_version: "1",
        state: "ended",
        started_at: "2026-01-01T00:00:00.000Z",
        ended_at: "2026-01-01T00:00:10.000Z",
        ...extra,
      };
    }
    return records;
  };
  const usage30 = copyUsageFromRecords(makeRecords(30), { env: base });
  assert.equal(usage30.calls, 30);
  assert.equal(copyDestinationRefusal(TEST_CALLER, { env: base, usage: usage30, kind: "dial", includesCurrentCall: true }), null);
  assert.equal(
    copyDestinationRefusal(TEST_CALLER, { env: base, usage: { ...usage30, calls: 31 }, kind: "dial", includesCurrentCall: true }).code,
    "COPY_CALL_LIMIT",
  );
  // New call not yet in records -> the 31st is refused.
  assert.equal(
    copyDestinationRefusal(TEST_CALLER, { env: base, usage: usage30, kind: "dial" }).code,
    "COPY_CALL_LIMIT",
  );
  assert.equal(
    copyInboundRefusal({ env: base, from: TEST_CALLER, to: COPY_NUMBER, usage: usage30 }).code,
    "COPY_CALL_LIMIT",
  );
  // Concurrent calls: 4 allowed including current, 5th refused; inbound 5th refused.
  const active4 = { version: "1", calls: 4, active: 4, seconds: 0, dollars: 0 };
  assert.equal(copyDestinationRefusal(TEST_CALLER, { env: base, usage: active4, kind: "dial", includesCurrentCall: true }), null);
  assert.equal(
    copyDestinationRefusal(TEST_CALLER, { env: base, usage: { ...active4, active: 5 }, kind: "dial", includesCurrentCall: true }).code,
    "COPY_CONCURRENT_LIMIT",
  );
  assert.equal(
    copyDestinationRefusal(TEST_CALLER, { env: base, usage: active4, kind: "dial" }).code,
    "COPY_CONCURRENT_LIMIT",
  );
  // Dollars per version: 12 dollars spent refuses the next call; another version resets.
  const spent12 = { version: "1", calls: 5, active: 0, seconds: 0, dollars: 12 };
  assert.equal(
    copyDestinationRefusal(TEST_CALLER, { env: base, usage: spent12, kind: "dial" }).code,
    "COPY_DOLLAR_LIMIT",
  );
  assert.equal(
    copyDestinationRefusal(TEST_CALLER, { env: base, usage: spent12, kind: "dial", includesCurrentCall: true }).code,
    "COPY_DOLLAR_LIMIT",
  );
  assert.equal(
    copyDestinationRefusal(TEST_CALLER, { env: base, usage: { ...spent12, dollars: 11.99 }, kind: "dial" }),
    null,
  );
  const nextVersion = copyEnv({ COPY_VERSION: "2" });
  assert.equal(copyUsageFromRecords(makeRecords(30), { env: nextVersion }).calls, 0);
  // Money comes from call duration at $0.17/min.
  const timed = copyUsageFromRecords(
    {
      "call:c1": {
        id: "c1",
        copy_version: "1",
        state: "ended",
        started_at: "2026-01-01T00:00:00.000Z",
        ended_at: "2026-01-01T00:05:00.000Z",
      },
    },
    { env: base },
  );
  assert.equal(timed.seconds, 300);
  assert.ok(Math.abs(timed.dollars - 0.85) < 0.001);
});

test("copy dial caps Telnyx time_limit_secs at 5 minutes", async () => {
  const env = copyEnv({ TELNYX_API_KEY: "test-key" });
  const bodies = [];
  const client = {
    dial: async (body) => {
      bodies.push(body);
      return { data: { call_control_id: "cc1" } };
    },
  };
  const settings = { connectionId: "conn1", fromNumber: COPY_NUMBER };
  const call = { id: "c1", conference_participants: [] };
  // Demo mode avoids a live staff-phone number lookup.
  const result = await dispatchTelnyxCommand(
    { type: "dial", sessionId: "c1", role: "customer", to: COPY_NUMBER, timeLimitSecs: 6000, clientState: { role: "customer" } },
    { client, call, settings, mode: "demo", commandId: "cmd1", deps: { env }, env },
  );
  assert.equal(result.callControlId, "cc1");
  assert.equal(bodies.length, 1);
  assert.equal(bodies[0].time_limit_secs, 300);
  assert.equal(bodies[0].from, COPY_NUMBER);
  await dispatchTelnyxCommand(
    { type: "dial", sessionId: "c1", role: "customer", to: COPY_NUMBER, clientState: { role: "customer" } },
    { client, call, settings, mode: "demo", commandId: "cmd2", deps: { env }, env },
  );
  assert.equal(bodies[1].time_limit_secs, 300);
});

test("copy manifests carry copy guard rails, recording off, and no colliding old URL name", () => {
  for (const file of ["golive/copy/site/func.toml", "golive/copy/relay/telnyx.toml"]) {
    const text = readFileSync(file, "utf8");
    const manifest = parseManifest(text);
    const env = manifest.table("env_vars") ?? {};
    const shared = manifest.table("env_vars.shared") ?? {};
    const all = { ...env, ...shared };
    assert.equal(all.COPY_OF_LIVE, "1", `${file} sets COPY_OF_LIVE`);
    assert.equal(all.COPY_ALLOWED_NUMBERS, `${COPY_NUMBER},${TEST_CALLER}`, `${file} allowlist`);
    assert.equal(all.COPY_MAX_CALLS, "30", `${file} call cap`);
    assert.equal(all.COPY_MAX_DOLLARS, "12", `${file} dollar cap`);
    assert.equal(all.COPY_MAX_CONCURRENT, "4", `${file} concurrency cap`);
    assert.equal(all.COPY_MAX_CALL_MINUTES, "5", `${file} minute cap`);
    assert.equal(all.CENTER_RELAY_URL, "https://audio-relay-staging.example.com", `${file} prefers new relay name`);
    assert.equal(all.SOFTPHONE_RELAY_URL, undefined, `${file} does not shadow old relay name`);
    assert.equal(all.CC_RECORDING_BUCKET, undefined, `${file} has recording off`);
    assert.equal(all.CC_FEATURE_RECORDING, undefined, `${file} has recording off`);
  }
  const site = parseManifest(readFileSync("golive/copy/site/func.toml", "utf8")).table("env_vars");
  assert.equal(site.TELNYX_FROM_NUMBER, COPY_NUMBER);
  assert.equal(site.TELNYX_CONNECTION_ID, "<COPY_VOICE_APP_ID>");
  assert.equal(site.CC_PERSON_LOGIN, "1");
});

test("copy health reports whether the saved voice app is the copy voice application without printing ids", async () => {
  const env = copyEnv({ TELNYX_CONNECTION_ID: "copy-app-1" });
  assert.deepEqual(voiceAppCheck(env, "copy-app-1"), { expected: true, stored: true, matches: true });
  assert.deepEqual(voiceAppCheck(env, "live-app-9"), { expected: true, stored: true, matches: false });
  assert.deepEqual(voiceAppCheck(copyEnv(), "x"), { expected: false, stored: true, matches: false });
  assert.deepEqual(voiceAppCheck(env, ""), { expected: true, stored: false, matches: false });

  const q = (connectionId) => async () => [{ value: JSON.stringify({ connectionId }) }];
  const ok = await copyVoiceAppHealth(env, { query: q("copy-app-1") });
  assert.deepEqual(ok, { expected: true, stored: true, matches: true });
  const mismatch = await copyVoiceAppHealth(env, { query: q("live-app-9") });
  assert.deepEqual(mismatch, { expected: true, stored: true, matches: false });
  assert.equal(JSON.stringify(mismatch).includes("live-app-9"), false, "never prints a connection id");
  const badJson = await copyVoiceAppHealth(env, { query: async () => [{ value: "{not json" }] });
  assert.deepEqual(badJson, { expected: true, stored: false, matches: false });
  const unknown = await copyVoiceAppHealth(env, {
    query: async () => {
      throw new Error("db down");
    },
  });
  assert.equal(unknown.matches, null);
  assert.equal(JSON.stringify(unknown).includes("db down"), false);
  const plain = await copyVoiceAppHealth(copyEnv({ COPY_OF_LIVE: "0" }), {
    query: async () => {
      throw new Error("must not query");
    },
  });
  assert.equal(plain, null);
  const health = siteConfigHealth(env, { voiceApp: mismatch });
  assert.deepEqual(health.copy.voiceApp, mismatch);
});
