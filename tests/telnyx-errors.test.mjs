import test from "node:test";
import assert from "node:assert/strict";
import {
  classifyTelnyxError,
  parseRetryAfterMs,
  isCallAlreadyEnded,
  MAX_RATE_LIMIT_WAIT_MS,
} from "../lib/telnyx-errors.mjs";
import { createTelnyxClient } from "../lib/telnyx-client.mjs";
import { createFakeTelnyxServer } from "../tools/fake-telnyx/server.mjs";

function fakeResponse(status, body, headers = {}) {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: new Headers(headers),
    async text() {
      return body === null ? "" : JSON.stringify(body);
    },
  };
}

test("telnyx-errors: 90018 on hangup is done; 404 and 90015 ask Telnyx first; 4xx are never; 429/408/5xx wait or retry", () => {
  assert.equal(isCallAlreadyEnded({ status: 422, code: "90018" }, { command: "hangup" }), true);
  assert.equal(isCallAlreadyEnded({ status: 404 }, { command: "hangup" }), false);
  assert.equal(isCallAlreadyEnded({ status: 422, code: "90015" }, { command: "hangup" }), false);
  assert.equal(isCallAlreadyEnded({ status: 404 }, { command: "get_call" }), true);
  assert.equal(isCallAlreadyEnded({ status: 400, code: "90009" }, { command: "hangup" }), false);
  const refused404 = classifyTelnyxError({ status: 404 }, { command: "hangup" });
  assert.equal(refused404.action, "never");
  assert.equal(refused404.alreadyEnded, undefined);
  const invalidId = classifyTelnyxError({ status: 422, code: "90015" }, { command: "hangup" });
  assert.equal(invalidId.action, "never");

  const ended = classifyTelnyxError(
    { status: 422, code: "90018" },
    { command: "hangup" },
  );
  assert.equal(ended.action, "done");
  assert.equal(ended.alreadyEnded, true);

  const endedOther = classifyTelnyxError(
    { status: 422, code: "90018" },
    { command: "dtmf" },
  );
  assert.equal(endedOther.action, "never");

  for (const status of [400, 401, 403, 404, 422]) {
    const result = classifyTelnyxError({ status, code: "10007" }, { command: "speak" });
    assert.equal(result.action, "never", `status ${status} must not repeat unchanged`);
    assert.equal(result.unknown, false);
  }

  const five = classifyTelnyxError({ status: 500, code: "10012" }, { command: "speak" });
  assert.equal(five.action, "retry");
  assert.equal(five.waitMs, 0);

  const timeout = classifyTelnyxError(
    { code: "TELNYX_TIMEOUT", status: 504, timeout: true },
    { command: "hangup", timedOut: true },
  );
  assert.equal(timeout.action, "wait");
  assert.equal(timeout.unknown, true);

  const rate = classifyTelnyxError(
    { status: 429, code: "10011", headers: { "retry-after": "3" } },
    { command: "speak", now: 1000 },
  );
  assert.equal(rate.action, "wait");
  assert.equal(rate.waitMs, 3000);

  const dialRate = classifyTelnyxError({ status: 429, code: "90103" }, { command: "dial" });
  assert.equal(dialRate.action, "wait");

  const streaming = classifyTelnyxError({ status: 422, code: "90046" }, { command: "stream_start" });
  assert.equal(streaming.action, "never");
});

test("telnyx-errors: retry-after parsing is bounded and accepts seconds, dates, or reset", () => {
  assert.equal(parseRetryAfterMs({ "retry-after": "2" }, 1000), 2000);
  assert.equal(parseRetryAfterMs({ "Retry-After": "999" }, 1000), MAX_RATE_LIMIT_WAIT_MS);
  assert.equal(
    parseRetryAfterMs({ "x-ratelimit-reset": "5" }, 1000),
    5000,
  );
  const at = new Date(10_000).toUTCString();
  assert.equal(parseRetryAfterMs({ "retry-after": at }, 1000), 9000);
  assert.equal(parseRetryAfterMs({}, 1000), null);
});

test("telnyx client keeps code, meta, retry-after and rate-limit headers on the error", async () => {
  const client = createTelnyxClient({
    env: { TELNYX_API_KEY: "k" },
    baseUrl: "http://127.0.0.1:9/v2",
    fetchImpl: async () =>
      fakeResponse(
        429,
        {
          errors: [
            {
              code: "10011",
              title: "Too many requests",
              detail: "slow down",
              meta: { source: "gateway" },
            },
          ],
        },
        {
          "retry-after": "4",
          "x-ratelimit-limit": "30",
          "x-ratelimit-remaining": "0",
          "x-ratelimit-reset": "5",
        },
      ),
  });
  await assert.rejects(
    () => client.speak("cc-1", "hello"),
    (error) => {
      assert.equal(error.status, 429);
      assert.equal(error.code, "10011");
      assert.deepEqual(error.meta, { source: "gateway" });
      assert.equal(error.headers["retry-after"], "4");
      assert.equal(error.headers["x-ratelimit-limit"], "30");
      assert.equal(error.headers["x-ratelimit-remaining"], "0");
      assert.equal(error.retryAfterMs, 4000);
      return true;
    },
  );
});

test("fake Telnyx: errors carry their code and meta", async () => {
  const fake = await createFakeTelnyxServer();
  try {
    const response = await fetch(`${fake.origin}/v2/calls/cc-missing/actions/hangup`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ command_id: "cmd-1" }),
    });
    assert.equal(response.status, 422);
    const body = await response.json();
    assert.equal(body.errors[0].code, "90018");
    assert.equal(body.errors[0].title, "Call has already ended");

    fake.failNext({
      method: "POST",
      pathIncludes: "/calls/",
      status: 429,
      code: "10011",
      title: "Too many requests",
      detail: "wait",
      meta: { retry_after: 2 },
    });
    const second = await fetch(`${fake.origin}/v2/calls/cc-x/actions/speak`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ payload: "hi" }),
    });
    assert.equal(second.status, 429);
    const secondBody = await second.json();
    assert.equal(secondBody.errors[0].code, "10011");
    assert.deepEqual(secondBody.errors[0].meta, { retry_after: 2 });
  } finally {
    await fake.close();
  }
});

test("sender: 429 waits as Retry-After says, 400 stops, timeout repeats the same command_id", async () => {
  const { MemoryStore } = await import("../lib/center/store.mjs");
  const { openCenter } = await import("../lib/center/center.mjs");
  const { createSender } = await import("../lib/center/sender.mjs");
  const plans = {
    "test.cmd": (state, event) => ({ commands: event.commands ?? [] }),
    "call.confirmControl": (state, event) => ({
      changes: { events: [...(state.events ?? []), event] },
      result: { ok: true },
    }),
  };
  let now = 10_000;
  const store = new MemoryStore({ records: { meta: { schema: 1 } } });
  const center = await openCenter({ store, plans, clock: () => now });
  const cmd = (sessionId) => ({
    command: "speak",
    callId: sessionId,
    params: { type: "speak", sessionId },
  });
  await center.submit({
    type: "test.cmd",
    commands: [cmd("c-rate"), cmd("c-bad"), cmd("c-time")],
  });
  const ids = [];
  const sender = createSender({
    center,
    clock: () => now,
    timeoutMs: 200,
    logger: { warn() {}, info() {}, error() {} },
    execute: async (row) => {
      ids.push(row.commandId);
      if (row.params.sessionId === "c-rate") {
        throw Object.assign(new Error("rate limited"), {
          status: 429,
          code: "10011",
          headers: { "retry-after": "3" },
        });
      }
      if (row.params.sessionId === "c-bad") {
        throw Object.assign(new Error("bad"), { status: 400, code: "90009" });
      }
      throw Object.assign(new Error("timed out"), {
        status: 504,
        code: "TELNYX_TIMEOUT",
        timeout: true,
      });
    },
  });
  await sender.runOnce(now);
  const rows = Object.values(center.read()).filter(
    (v) => v && typeof v === "object" && v.command === "speak",
  );
  const byCall = new Map(rows.map((row) => [row.params.sessionId, row]));
  assert.equal(byCall.get("c-rate").nextAttemptAt, now + 3000);
  assert.equal(byCall.get("c-bad").phase, "failed");
  assert.equal(byCall.get("c-time").nextAttemptAt, now + 250);
  assert.deepEqual([...ids].sort(), ["cmd_1", "cmd_2", "cmd_3"]);
  // Timeout retry keeps the same command_id.
  now += 250;
  await sender.runOnce(now);
  assert.deepEqual(ids.slice(3), ["cmd_3"]);
});
