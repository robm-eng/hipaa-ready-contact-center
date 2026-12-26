import test from "node:test";
import assert from "node:assert/strict";
import {
  checkStaffPhoneKnown,
  validateStaffPhone,
} from "../lib/staff-phone.mjs";
import { resetRuntimeForTests, saveTelnyxSettings, getEngine } from "./helpers/center-harness.mjs";
import { signedInCookie } from "./helpers/person.mjs";
import { sql } from "../lib/db.mjs";

test("known fixtures: demo blocks the AI test caller but allows sample data", () => {
  assert.equal(checkStaffPhoneKnown("+12028675302", { mode: "demo" }).ok, false);
  assert.equal(
    checkStaffPhoneKnown("+12028675302", { mode: "demo" }).code,
    "STAFF_PHONE_AI_ASSISTANT",
  );
  assert.equal(checkStaffPhoneKnown("+14155550101", { mode: "demo" }).ok, true);
  assert.equal(
    checkStaffPhoneKnown("sip:luis@sip.contact-center.invalid", { mode: "demo" }).ok,
    true,
  );
  // The retired Test Desk number is only blocked in live mode.
  assert.equal(checkStaffPhoneKnown("+12028675303", { mode: "demo" }).ok, true);
});

test("live mode blocks both fixtures, sample 555 numbers, and AI assistant connections", () => {
  assert.equal(
    checkStaffPhoneKnown("+12028675302", { mode: "live" }).code,
    "STAFF_PHONE_AI_ASSISTANT",
  );
  assert.equal(
    checkStaffPhoneKnown("+12028675303", { mode: "live" }).code,
    "STAFF_PHONE_TEST_DESK",
  );
  assert.equal(
    checkStaffPhoneKnown("+12025550100", { mode: "live" }).code,
    "STAFF_PHONE_SAMPLE",
  );
  const numbers = [
    {
      phone_number: "+12021234523",
      connection_name: "ai-assistant-00000000-0000-4000-8000-000000000021",
    },
  ];
  const blocked = checkStaffPhoneKnown("+12021234523", { mode: "live", numbers });
  assert.equal(blocked.ok, false);
  assert.equal(blocked.code, "STAFF_PHONE_AI_ASSISTANT");
  assert.equal(
    checkStaffPhoneKnown("+12021234524", {
      mode: "live",
      numbers: [{ phone_number: "+12021234524", connection_name: "Contact Center" }],
    }).ok,
    true,
  );
});

test("live lookup rejects AI-assistant routing, allows normal numbers, and fails closed", async () => {
  const assistant = {
    findPhoneNumber: async () => ({
      data: [
        {
          phone_number: "+12021234523",
          connection_name: "ai-assistant-00000000-0000-4000-8000-000000000021",
        },
      ],
    }),
  };
  const rejected = await validateStaffPhone("+12021234523", {
    mode: "live",
    client: assistant,
  });
  assert.equal(rejected.ok, false);
  assert.equal(rejected.code, "STAFF_PHONE_AI_ASSISTANT");

  const normal = {
    findPhoneNumber: async () => ({
      data: [{ phone_number: "+12021234524", connection_name: "Contact Center" }],
    }),
  };
  assert.equal(
    (await validateStaffPhone("+12021234524", { mode: "live", client: normal })).ok,
    true,
  );

  // External numbers that are not on the Telnyx account are allowed.
  const external = { findPhoneNumber: async () => ({ data: [] }) };
  assert.equal(
    (await validateStaffPhone("+12021234525", { mode: "live", client: external })).ok,
    true,
  );

  const failed = {
    findPhoneNumber: async () => {
      throw new Error("network down");
    },
  };
  const closed = await validateStaffPhone("+12021234525", {
    mode: "live",
    client: failed,
  });
  assert.equal(closed.ok, false);
  assert.equal(closed.code, "STAFF_PHONE_LOOKUP_FAILED");

  let looked = 0;
  await validateStaffPhone("sip:desk@example.invalid", {
    mode: "live",
    client: {
      findPhoneNumber: async () => {
        looked += 1;
        return { data: [] };
      },
    },
  });
  assert.equal(looked, 0);
});

test("saving settings refuses the AI test caller and keeps the stored endpoint", async () => {
  try {
    await sql("delete from telnyx_settings").catch(() => {});
    await resetRuntimeForTests();
    await assert.rejects(
      () =>
        saveTelnyxSettings({
          agentId: "agt_maya",
          agentEndpoint: "+12028675302",
        }),
      (error) => {
        assert.equal(error.status, 400);
        assert.equal(error.code, "STAFF_PHONE_AI_ASSISTANT");
        assert.match(error.message, /one of our AI test numbers/);
        return true;
      },
    );
    const agent = getEngine().snapshot().agents.find((a) => a.id === "agt_maya");
    assert.equal(agent.endpoint_value, "+14155550101");

    const saved = await saveTelnyxSettings({
      agentId: "agt_maya",
      agentEndpoint: "+14155550199",
    });
    assert.equal(saved.snapshot.settings.agentEndpoint, "+14155550199");
    assert.equal(
      getEngine().snapshot().agents.find((a) => a.id === "agt_maya").endpoint_value,
      "+14155550199",
    );
  } finally {
    await sql("delete from telnyx_settings").catch(() => {});
    await resetRuntimeForTests();
  }
});

test("live save looks the number up and rejects AI-assistant connections", async () => {
  const previousKey = process.env.TELNYX_API_KEY;
  const originalFetch = globalThis.fetch;
  process.env.TELNYX_API_KEY = "test-key";
  globalThis.fetch = async (url) => {
    const target = new URL(String(url));
    assert.match(target.pathname, /\/v2\/phone_numbers$/);
    const asked = target.searchParams.get("filter[phone_number]");
    if (asked === "+12021234523") {
      return new Response(
        JSON.stringify({
          data: [
            {
              phone_number: "+12021234523",
              connection_name: "ai-assistant-00000000-0000-4000-8000-000000000021",
            },
          ],
        }),
        { status: 200 },
      );
    }
    return new Response(JSON.stringify({ data: [] }), { status: 200 });
  };
  try {
    await sql("delete from telnyx_settings").catch(() => {});
    await resetRuntimeForTests();
    await assert.rejects(
      () =>
        saveTelnyxSettings({
          agentId: "agt_maya",
          agentEndpoint: "+12021234523",
        }),
      (error) => {
        assert.equal(error.status, 400);
        assert.equal(error.code, "STAFF_PHONE_AI_ASSISTANT");
        return true;
      },
    );
    const saved = await saveTelnyxSettings({
      agentId: "agt_maya",
      agentEndpoint: "+12021234524",
    });
    assert.equal(saved.snapshot.settings.agentEndpoint, "+12021234524");
  } finally {
    globalThis.fetch = originalFetch;
    if (previousKey === undefined) delete process.env.TELNYX_API_KEY;
    else process.env.TELNYX_API_KEY = previousKey;
    await sql("delete from telnyx_settings").catch(() => {});
    await resetRuntimeForTests();
  }
});

test("agent endpoint route applies the same guard", async () => {
  const { POST } = await import("../app/api/agent/route.js");
  try {
    await sql("delete from telnyx_settings").catch(() => {});
    await resetRuntimeForTests();
    const cookie = await signedInCookie({
      username: "staff.phone.route.admin",
      role: "admin",
      staffId: "agt_maya",
    });
    const blocked = await POST(
      new Request("http://127.0.0.1:3000/api/agent", {
        method: "POST",
        headers: { "Content-Type": "application/json", cookie },
        body: JSON.stringify({
          agentId: "agt_maya",
          endpointType: "pstn",
          endpointValue: "+12028675302",
        }),
      }),
    );
    assert.equal(blocked.status, 400);
    const body = await blocked.json();
    assert.equal(body.code, "STAFF_PHONE_AI_ASSISTANT");
    assert.equal(
      getEngine().snapshot().agents.find((a) => a.id === "agt_maya").endpoint_value,
      "+14155550101",
    );
  } finally {
    await sql("delete from telnyx_settings").catch(() => {});
    await resetRuntimeForTests();
  }
});
