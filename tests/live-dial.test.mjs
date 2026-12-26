import test from "node:test";
import assert from "node:assert/strict";
import { createTelnyxClient } from "../lib/telnyx-client.mjs";
import { errorResponse } from "../lib/viewer.mjs";
import { sql } from "../lib/db.mjs";
import {
  ensureRuntime,
  mutate,
  resetRuntimeForTests,
  saveTelnyxSettings,
} from "./helpers/center-harness.mjs";

test("Telnyx dial failures include the redacted Telnyx reason", async () => {
  const client = createTelnyxClient({
    env: { TELNYX_API_KEY: "test-key" },
    fetchImpl: async () =>
      new Response(
        JSON.stringify({
          errors: [{ title: "Invalid destination", detail: "The destination +14155550101 is invalid." }],
        }),
        { status: 422 },
      ),
  });

  await assert.rejects(
    () => client.dial({ connection_id: "conn_1", to: "+14155550101", from: "+13125550100" }),
    (error) => {
      assert.match(error.message, /Telnyx API POST \/calls failed/);
      assert.match(error.message, /destination \[redacted-phone\] is invalid/);
      assert.equal(error.message.includes("+14155550101"), false);
      return true;
    },
  );
});

test("API errors keep the Telnyx reason for the dashboard", async () => {
  const error = new Error("Telnyx API POST /calls failed");
  error.status = 422;
  error.details = "Invalid destination";
  const response = errorResponse(error);
  const body = await response.json();
  assert.equal(response.status, 422);
  assert.equal(body.error, "Telnyx API POST /calls failed: Invalid destination");
});

test("live mode refuses to dial a sample 555 agent number", async () => {
  const previousKey = process.env.TELNYX_API_KEY;
  process.env.TELNYX_API_KEY = "test-key";
  try {
    await resetRuntimeForTests();
    await ensureRuntime();
    await saveTelnyxSettings({
      connectionId: "conn_live_test",
      fromNumber: "+13125550100",
    });
    await assert.rejects(
      () =>
        mutate((engine) =>
          engine.startOutbound({
            agentId: "agt_maya",
            destination: "+13125550199",
          }),
        ),
      /made-up sample number/,
    );
  } finally {
    if (previousKey === undefined) delete process.env.TELNYX_API_KEY;
    else process.env.TELNYX_API_KEY = previousKey;
    await sql("delete from telnyx_settings").catch(() => {});
    await resetRuntimeForTests();
  }
});
