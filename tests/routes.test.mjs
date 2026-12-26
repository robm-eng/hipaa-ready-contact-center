import test from "node:test";
import assert from "node:assert/strict";
import { GET as healthGET } from "../app/api/health/route.js";
import { GET as rootHealthGET } from "../app/health/route.js";
import { GET as livenessGET } from "../app/health/liveness/route.js";
import { GET as sessionGET } from "../app/api/auth/session/route.js";
import { GET as eventsGET } from "../app/api/events/route.js";
import { GET as routingGET, POST as routingPOST } from "../app/api/routing/route.js";
import { GET as faxesGET, POST as faxesPOST } from "../app/api/faxes/route.js";
import { POST as faxPOST } from "../app/api/faxes/[id]/route.js";
import { GET as faxMediaGET } from "../app/api/faxes/[id]/media/route.js";
import { POST as faxOutboundPOST } from "../app/api/faxes/outbound/route.js";
import { POST as voiceWebhookPOST } from "../app/api/telnyx/voice/webhook/route.js";
import { POST as faxWebhookPOST } from "../app/api/telnyx/fax/webhook/route.js";
import { POST as messagingWebhookPOST } from "../app/api/telnyx/messaging/webhook/route.js";
import { GET as setupGET, POST as setupPOST } from "../app/api/telnyx/setup/route.js";
import { ensureRuntime, resetRuntimeForTests } from "./helpers/center-harness.mjs";
import { signedInCookie } from "./helpers/person.mjs";

function req(url, { method = "GET", headers = {}, body } = {}) {
  return new Request(url, {
    method,
    headers: { host: "127.0.0.1:3100", "content-type": "application/json", ...headers },
    body: body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body),
  });
}

function withEnv(values, fn) {
  const previous = {};
  for (const key of Object.keys(values)) {
    previous[key] = process.env[key];
    if (values[key] === undefined) delete process.env[key];
    else process.env[key] = values[key];
  }
  return Promise.resolve()
    .then(fn)
    .finally(() => {
      for (const key of Object.keys(values)) {
        if (previous[key] === undefined) delete process.env[key];
        else process.env[key] = previous[key];
      }
    });
}

test("health and session routes answer without leaking caller state", async () => {
  // The no-cookie local admin viewer only exists with person sign-in off.
  await withEnv({ CC_PERSON_LOGIN: "0", CC_OPERATOR_PASSWORD: undefined, TELNYX_API_KEY: undefined, TELNYX_PUBLIC_KEY: undefined }, async () => {
    const health = await healthGET();
    assert.equal(health.status, 200);
    assert.equal((await health.json()).ok, true);

    const rootHealth = await rootHealthGET();
    assert.equal(rootHealth.status, 200);
    assert.equal((await rootHealth.json()).ok, true);

    const liveness = await livenessGET();
    assert.equal(liveness.status, 200);
    assert.equal((await liveness.json()).status, "alive");

    const session = await sessionGET(req("http://127.0.0.1:3100/api/auth/session"));
    assert.equal(session.status, 200);
    const payload = await session.json();
    assert.equal(payload.viewer.role, "admin");
    assert.equal(payload.viewer.kind, "local");

    const rejected = await sessionGET(
      req("http://127.0.0.1:3100/api/auth/session", {
        headers: { cookie: "cc_operator_session=not-a-real-session" },
      }),
    );
    assert.equal(rejected.status, 401);
  });
});

test("setup route returns a safe demo-mode payload and rejects an invalid session", async () => {
  await withEnv(
    { CC_OPERATOR_PASSWORD: undefined, TELNYX_API_KEY: undefined, TELNYX_PUBLIC_KEY: undefined },
    async () => {
      await resetRuntimeForTests();
      try {
        await ensureRuntime();
        const cookie = await signedInCookie({
          username: "routes.setup.admin",
          role: "admin",
          staffId: "agt_maya",
        });
        const res = await setupGET(
          req("http://127.0.0.1:3100/api/telnyx/setup", { headers: { cookie } }),
        );
        assert.equal(res.status, 200);
        const body = await res.json();
        assert.equal(body.mode, "demo");
        assert.equal(body.apiKeyConfigured, false);
        assert.equal(body.keyTest, null);
        assert.match(body.warning, /sample data/i);
        assert.equal(JSON.stringify(body).includes("test-key"), false);

        const forged = await setupGET(
          req("http://127.0.0.1:3100/api/telnyx/setup", {
            headers: { cookie: "cc_operator_session=not-a-real-session" },
          }),
        );
        assert.equal(forged.status, 401);

        const blockedStaffPhone = await setupPOST(
          req("http://127.0.0.1:3100/api/telnyx/setup", {
            method: "POST",
            headers: { cookie },
            body: { agentEndpoint: "+12028675302" },
          }),
        );
        assert.equal(blockedStaffPhone.status, 400);
      } finally {
        await resetRuntimeForTests();
      }
    },
  );
});

test("events route streams invalidation only and never caller details", async () => {
  await withEnv({ CC_OPERATOR_PASSWORD: undefined }, async () => {
    const cookie = await signedInCookie({ username: "routes.events.admin", role: "admin" });
    const response = await eventsGET(
      req("http://127.0.0.1:3100/api/events", { headers: { cookie } }),
    );
    assert.equal(response.status, 200);
    assert.match(response.headers.get("content-type"), /text\/event-stream/);
    const reader = response.body.getReader();
    const first = await reader.read();
    const chunk = new TextDecoder().decode(first.value);
    assert.match(chunk, /"type":"hello"/);
    assert.doesNotMatch(chunk, /\+1\d{10}|caller|patient|note/i);
    await reader.cancel();
  });
});

test("routing route reads and updates editable routes and queues", async () => {
  await withEnv({ CC_OPERATOR_PASSWORD: undefined }, async () => {
    await resetRuntimeForTests();
    try {
      await ensureRuntime();
      const cookie = await signedInCookie({ username: "routes.routing.admin", role: "admin" });
      const read = await routingGET(
        req("http://127.0.0.1:3100/api/routing", { headers: { cookie } }),
      );
      assert.equal(read.status, 200);
      const initial = await read.json();
      assert.ok(Array.isArray(initial.routes));
      assert.ok(initial.queues.length >= 3);

      const bad = await routingPOST(
        req("http://127.0.0.1:3100/api/routing", {
          method: "POST",
          headers: { cookie },
          body: { route: { phone_number: "12345" } },
        }),
      );
      assert.equal(bad.status, 400);

      const write = await routingPOST(
        req("http://127.0.0.1:3100/api/routing", {
          method: "POST",
          headers: { cookie },
          body: {
            route: {
              phone_number: "+12028675300",
              label: "Main intake line",
              enabled: true,
            },
            queue: { id: "q_intake", max_wait_seconds: 120, overflow_queue_id: "q_referral" },
          },
        }),
      );
      assert.equal(write.status, 200);
      const updated = await write.json();
      const route = updated.snapshot.routes.find((item) => item.phone_number === "+12028675300");
      assert.equal(route.label, "Main intake line");
      assert.deepEqual(route.queue_map, {
        "1": "q_intake",
        "2": "q_referral",
        "3": "q_triage",
      });
      const menuFieldRefused = await routingPOST(
        req("http://127.0.0.1:3100/api/routing", {
          method: "POST",
          headers: { cookie },
          body: {
            route: {
              phone_number: "+12028675300",
              default_queue: "q_referral",
            },
          },
        }),
      );
      assert.equal(menuFieldRefused.status, 400);
      assert.equal(
        (await menuFieldRefused.json()).error,
        "Change the menu in Setup, Phone menu.",
      );
    } finally {
      await resetRuntimeForTests();
    }
  });
});

test("fax routes list, simulate, review, read encrypted media, and queue outbound without email", async () => {
  await withEnv({ CC_OPERATOR_PASSWORD: undefined, TELNYX_API_KEY: undefined, TELNYX_PUBLIC_KEY: undefined }, async () => {
    await resetRuntimeForTests();
    try {
      await ensureRuntime();
      const cookie = await signedInCookie({ username: "routes.fax.admin", role: "admin" });
      const list = await faxesGET(
        req("http://127.0.0.1:3100/api/faxes", { headers: { cookie } }),
      );
      assert.equal(list.status, 200);
      assert.ok(Array.isArray((await list.json()).faxes));

      const simulated = await faxesPOST(
        req("http://127.0.0.1:3100/api/faxes", {
          method: "POST",
          headers: { cookie },
          body: { action: "simulate" },
        }),
      );
      assert.equal(simulated.status, 200);
      const faxes = (await simulated.json()).faxes;
      const inbound = faxes.find((fax) => fax.direction === "inbound");
      assert.ok(inbound, "demo inbound fax present");
      assert.equal(inbound.email_transit, false);

      const media = await faxMediaGET(
        req(`http://127.0.0.1:3100/api/faxes/${inbound.id}/media`, { headers: { cookie } }),
        { params: Promise.resolve({ id: inbound.id }) },
      );
      assert.equal(media.status, 200);
      assert.match(await media.text(), /SAMPLE DOCUMENT/);

      const reviewed = await faxPOST(
        req(`http://127.0.0.1:3100/api/faxes/${inbound.id}`, {
          method: "POST",
          headers: { cookie },
          body: { review_status: "reviewed", assigned_to: "Referral team" },
        }),
        { params: Promise.resolve({ id: inbound.id }) },
      );
      assert.equal(reviewed.status, 200);
      const reviewedRow = (await reviewed.json()).faxes.find((fax) => fax.id === inbound.id);
      assert.equal(reviewedRow.review_status, "reviewed");

      const outbound = await faxOutboundPOST(
        req("http://127.0.0.1:3100/api/faxes/outbound", {
          method: "POST",
          headers: { cookie },
          body: { to: "+14155550175", documentLabel: "Sample referral packet", simulateOutcome: "failed" },
        }),
      );
      assert.equal(outbound.status, 200);
      const result = await outbound.json();
      assert.equal(result.ok, true);
      assert.equal(result.simulated, true);
      assert.equal(result.fax.status, "queued");
      assert.equal(result.fax.direction, "outbound");
      assert.ok(result.faxes.every((fax) => fax.email_transit === false));
    } finally {
      await resetRuntimeForTests();
    }
  });
});

test("voice webhook route rejects unsigned live webhooks when the public key is missing and invalid JSON in demo mode", async () => {
  await withEnv({ TELNYX_API_KEY: "test-key-not-real", TELNYX_PUBLIC_KEY: undefined }, async () => {
    const live = await voiceWebhookPOST(
      req("http://127.0.0.1:3100/api/telnyx/voice/webhook", {
        method: "POST",
        body: { data: { id: "evt-unsigned", event_type: "call.initiated", payload: {} } },
      }),
    );
    assert.equal(live.status, 401);
    const payload = await live.json();
    assert.equal(payload.error, "invalid_signature");
    assert.equal(payload.reason, "public_key_missing");
  });

  await withEnv({ CC_OPERATOR_PASSWORD: undefined, TELNYX_API_KEY: undefined, TELNYX_PUBLIC_KEY: undefined }, async () => {
    const demo = await voiceWebhookPOST(
      req("http://127.0.0.1:3100/api/telnyx/voice/webhook", {
        method: "POST",
        body: "{not json",
      }),
    );
    assert.equal(demo.status, 400);
    assert.equal((await demo.json()).error, "invalid_json");
  });
});

test("fax and messaging webhook routes reject unsigned live webhooks and process demo events", async () => {
  const routes = [
    ["fax", faxWebhookPOST, "http://127.0.0.1:3100/api/telnyx/fax/webhook", "fax.queued"],
    ["messaging", messagingWebhookPOST, "http://127.0.0.1:3100/api/telnyx/messaging/webhook", "message.sent"],
  ];
  await withEnv({ TELNYX_API_KEY: "test-key-not-real", TELNYX_PUBLIC_KEY: undefined }, async () => {
    for (const [, handler, url, eventType] of routes) {
      const live = await handler(
        req(url, {
          method: "POST",
          body: { data: { id: `evt-unsigned-${eventType}`, event_type: eventType, payload: {} } },
        }),
      );
      assert.equal(live.status, 401);
      const payload = await live.json();
      assert.equal(payload.error, "invalid_signature");
      assert.equal(payload.reason, "public_key_missing");
    }
  });

  await withEnv({ CC_OPERATOR_PASSWORD: undefined, TELNYX_API_KEY: undefined, TELNYX_PUBLIC_KEY: undefined }, async () => {
    await resetRuntimeForTests();
    try {
      await ensureRuntime();
      for (const [source, handler, url, eventType] of routes) {
        const invalid = await handler(
          req(url, {
            method: "POST",
            body: "{not json",
          }),
        );
        assert.equal(invalid.status, 400);
        assert.equal((await invalid.json()).error, "invalid_json");

        const event = {
          data: {
            id: `evt-route-${source}`,
            event_type: eventType,
            payload:
              source === "fax"
                ? { fax_id: "fax-route-test", from: "+14155550175", to: "+14155550176" }
                : { id: "msg-route-test", to: [{ phone_number: "+14155550176", status: "sent" }] },
          },
        };
        const first = await handler(req(url, { method: "POST", body: event }));
        assert.equal(first.status, 200);
        const firstBody = await first.json();
        assert.equal(firstBody.received, true);
        assert.equal(firstBody.duplicate, false);
        assert.equal(firstBody.verification, "permissive");

        const second = await handler(req(url, { method: "POST", body: event }));
        assert.equal(second.status, 200);
        assert.equal((await second.json()).duplicate, true);
      }
    } finally {
      await resetRuntimeForTests();
    }
  });
});
