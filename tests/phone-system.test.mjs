import test from "node:test";
import assert from "node:assert/strict";

process.env.CC_LOCAL_DB_PATH = ":memory:";
delete process.env.CC_OPERATOR_PASSWORD;
for (const key of [
  "TELNYX_API_KEY",
  "TELNYX_PUBLIC_KEY",
  "TELNYX_CONNECTION_ID",
  "TELNYX_FROM_NUMBER",
  "TELNYX_API_BASE_URL",
  "CC_SUPPORT_CONTACT",
]) {
  delete process.env[key];
}

const {
  phoneSystemStatus,
  cleanSupportContact,
  DEFAULT_SUPPORT_CONTACT,
  PHONE_SYSTEM_MESSAGES,
} = await import("../lib/phone-system.mjs");
const { sql } = await import("../lib/db.mjs");
const { createCallEngine } = await import("../lib/call-engine.mjs");
const { captureEngineRecords } = await import("../lib/center/calls.mjs");
const { MemoryStore } = await import("../lib/center/store.mjs");
const { openApp, closeApp } = await import("../lib/center/app.mjs");
const { GET: setupGET } = await import("../app/api/telnyx/setup/route.js");
const { signedInUser } = await import("./helpers/person.mjs");
const { createFakeTelnyxServer } = await import("../tools/fake-telnyx/server.mjs");

const APP = {
  id: "app_fake_cc",
  application_name: "Fake QA Call Control",
  webhook_event_url: "https://app.example.test/api/telnyx/voice/webhook",
};
const NUMBER = {
  id: "num_fake_cc",
  phone_number: "+12028675300",
  status: "active",
  connection_id: "app_fake_cc",
  connection_name: "Fake QA Call Control",
};

function liveInput(overrides = {}) {
  return {
    mode: "live",
    signatureEnforced: true,
    connectionId: APP.id,
    fromNumber: NUMBER.phone_number,
    applications: [APP],
    numbers: [NUMBER],
    ...overrides,
  };
}

test("phone system: practice mode says no real calls and asks for no contact", () => {
  assert.deepEqual(phoneSystemStatus({ mode: "demo" }), {
    status: "practice",
    message: "Practice mode: no real calls",
    contact: null,
  });
  assert.deepEqual(phoneSystemStatus({ mode: "practice", supportContact: "Dana" }), {
    status: "practice",
    message: "Practice mode: no real calls",
    contact: null,
  });
});

test("phone system: all well is Working with no contact", () => {
  assert.deepEqual(phoneSystemStatus(liveInput({ supportContact: "Dana" })), {
    status: "working",
    message: "Working",
    contact: null,
  });
});

test("phone system: key refused (401/403) is not working and names the support contact", () => {
  assert.deepEqual(phoneSystemStatus(liveInput({ keyRefused: true })), {
    status: "not_working",
    message: "Not working: calls can't come in or go out",
    contact: DEFAULT_SUPPORT_CONTACT,
  });
  assert.deepEqual(
    phoneSystemStatus(liveInput({ keyRefused: true, supportContact: "Dana at Northstar" })),
    {
      status: "not_working",
      message: "Not working: calls can't come in or go out",
      contact: "Dana at Northstar",
    },
  );
});

test("phone system: timeout, network fault, 429 or 5xx while checking is unknown, quiet and names no contact", () => {
  const status = phoneSystemStatus(
    liveInput({ lookupFailed: true, supportContact: "Dana at Northstar" }),
  );
  assert.deepEqual(status, {
    status: "unknown",
    message: "Can't check the phone system right now. Calls may still work.",
    contact: null,
  });
});

test("phone system: signatures not enforced is not working", () => {
  assert.deepEqual(phoneSystemStatus(liveInput({ signatureEnforced: false })), {
    status: "not_working",
    message: "Not working: calls can't come in or go out",
    contact: DEFAULT_SUPPORT_CONTACT,
  });
});

test("phone system: no webhook address or a missing application is not working", () => {
  assert.deepEqual(
    phoneSystemStatus(
      liveInput({ applications: [{ ...APP, webhook_event_url: "" }] }),
    ),
    {
      status: "not_working",
      message: "Not working: calls can't come in or go out",
      contact: DEFAULT_SUPPORT_CONTACT,
    },
  );
  assert.equal(
    phoneSystemStatus(liveInput({ applications: [], connectionId: "app_missing" })).status,
    "not_working",
  );
  assert.equal(
    phoneSystemStatus(liveInput({ connectionId: "", supportContact: "Dana" })).message,
    "Not working: calls can't come in or go out",
  );
});

test("phone system: an unreadable list is unknown in plain words, not a number problem", () => {
  const status = phoneSystemStatus(
    liveInput({ lookupFailed: true, supportContact: "Dana" }),
  );
  assert.equal(status.status, "unknown");
  assert.equal(status.message, PHONE_SYSTEM_MESSAGES.unknown);
  assert.equal(status.contact, null);
  assert.equal(/error|timeout|status|http|https/i.test(status.message), false);
});

test("phone system: a missing number or one on another application is partly working", () => {
  for (const numbers of [
    [],
    [{ ...NUMBER, status: "deleted" }],
    [{ ...NUMBER, connection_id: "app_other" }],
    [{ ...NUMBER, connection_id: "" }],
  ]) {
    assert.deepEqual(
      phoneSystemStatus(liveInput({ numbers, supportContact: "Dana" })),
      {
        status: "partly_working",
        message: "Partly working: the number customers see isn't connected",
        contact: "Dana",
      },
    );
  }
  assert.deepEqual(
    phoneSystemStatus(
      liveInput({
        numbers: [{ ...NUMBER, connection_id: "app_other" }],
        connectionId: "app_other",
        applications: [
          APP,
          { id: "app_other", application_name: "Other", webhook_event_url: "https://other.example.test/hook" },
        ],
      }),
    ),
    { status: "working", message: "Working", contact: null },
  );
});

test("phone system: severe problems beat the number problem", () => {
  const status = phoneSystemStatus(
    liveInput({
      signatureEnforced: false,
      numbers: [],
      supportContact: "Dana",
    }),
  );
  assert.equal(status.status, "not_working");
  assert.equal(status.message, "Not working: calls can't come in or go out");
  assert.equal(status.contact, "Dana");
});

test("phone system: only status, message and contact are returned and contact is plain single-line text", () => {
  const dirty = phoneSystemStatus(
    liveInput({
      keyRefused: true,
      supportContact: "  Dana\n\tNorthstar   Support  ",
    }),
  );
  assert.deepEqual(Object.keys(dirty).sort(), ["contact", "message", "status"]);
  assert.equal(dirty.contact, "Dana Northstar Support");
  assert.equal(cleanSupportContact("Dana. "), "Dana");
  assert.equal(cleanSupportContact("   "), "");
  assert.equal(cleanSupportContact(42), "");

  const leaked = JSON.stringify(
    phoneSystemStatus(
      liveInput({
        keyRefused: true,
        connectionId: "app_secret_id",
        fromNumber: "+12028675300",
        supportContact: "Dana",
      }),
    ),
  );
  assert.equal(leaked.includes("app_secret_id"), false);
  assert.equal(leaked.includes("+12028675300"), false);
  assert.equal(leaked.includes("https://"), false);
  assert.equal(leaked.includes("fake-key"), false);
});

async function openTestApp(settings = {}) {
  const records = captureEngineRecords(
    createCallEngine({
      settings: { autoRing: false, softphone: false, mode: "demo", ...settings },
    }),
  );
  return openApp({
    store: new MemoryStore({ records, version: 1 }),
    clock: () => Date.UTC(2026, 11, 24, 12, 0, 0),
    start: false,
  });
}

function req(url, { cookie } = {}) {
  return new Request(url, {
    method: "GET",
    headers: {
      host: "127.0.0.1:3100",
      "content-type": "application/json",
      ...(cookie ? { cookie } : {}),
    },
  });
}

async function withEnv(values, fn) {
  const previous = {};
  for (const key of Object.keys(values)) {
    previous[key] = process.env[key];
    if (values[key] === undefined) delete process.env[key];
    else process.env[key] = values[key];
  }
  try {
    return await fn();
  } finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

async function resetAuth() {
  for (const table of ["audit_log", "auth_sessions", "login_attempts", "users"]) {
    await sql(`delete from ${table}`).catch(() => {});
  }
}

test("setup GET keeps its old answers and reports practice mode in phoneSystem", async () => {
  await resetAuth();
  const app = await openTestApp();
  try {
    const admin = await signedInUser({ username: "phone.system.demo", role: "admin" });
    const res = await setupGET(
      req("http://127.0.0.1:3100/api/telnyx/setup", { cookie: admin.cookie }),
    );
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.mode, "demo");
    assert.deepEqual(body.phoneSystem, {
      status: "practice",
      message: "Practice mode: no real calls",
      contact: null,
    });
    for (const key of [
      "mode",
      "apiKeyConfigured",
      "signatureEnforced",
      "connectionId",
      "fromNumber",
      "autoRing",
      "agentEndpoint",
      "keyTest",
      "phoneNumbers",
      "callControlApplications",
      "agentEndpointCheck",
      "warning",
      "phoneSystem",
    ]) {
      assert.equal(Object.hasOwn(body, key), true, key);
    }
  } finally {
    await closeApp();
    await resetAuth();
  }
});

test("setup GET live: working, key refused, signatures, list failure, number on another application", async () => {
  const fake = await createFakeTelnyxServer({
    numbers: [NUMBER],
    applications: [APP],
  });
  try {
    await withEnv(
      {
        TELNYX_API_KEY: "fake-key-phone-system-test",
        TELNYX_PUBLIC_KEY: "fake-public-key",
        TELNYX_API_BASE_URL: fake.url,
        TELNYX_CONNECTION_ID: undefined,
        TELNYX_FROM_NUMBER: undefined,
        CC_SUPPORT_CONTACT: undefined,
      },
      async () => {
        await resetAuth();
        let app = await openTestApp({
          connectionId: APP.id,
          fromNumber: NUMBER.phone_number,
        });
        try {
          const admin = await signedInUser({ username: "phone.system.live", role: "admin" });
          const url = "http://127.0.0.1:3100/api/telnyx/setup";
          const first = await (await setupGET(req(url, { cookie: admin.cookie }))).json();
          assert.equal(first.mode, "live");
          assert.equal(first.keyTest.ok, true);
          assert.deepEqual(first.phoneSystem, {
            status: "working",
            message: "Working",
            contact: null,
          });
          assert.equal(first.phoneNumbers.length, 1);
          assert.equal(first.callControlApplications[0].webhook_event_url, APP.webhook_event_url);

          // Signatures not enforced.
          await withEnv({ TELNYX_PUBLIC_KEY: undefined }, async () => {
            const res = await setupGET(req(url, { cookie: admin.cookie }));
            assert.equal(res.status, 200);
            const body = await res.json();
            assert.equal(body.signatureEnforced, false);
            assert.deepEqual(body.phoneSystem, {
              status: "not_working",
              message: "Not working: calls can't come in or go out",
              contact: DEFAULT_SUPPORT_CONTACT,
            });
          });

          // Key refused (401/403): keep the old keyTest detail outside phoneSystem.
          await withEnv({ CC_SUPPORT_CONTACT: "Dana Support" }, async () => {
            for (const status of [401, 403]) {
              fake.failNext({
                method: "GET",
                pathIncludes: "/phone_numbers",
                status,
                title: "Unauthorized",
                detail: "raw-key-refusal-detail",
              });
              const res = await setupGET(req(url, { cookie: admin.cookie }));
              assert.equal(res.status, 200);
              const body = await res.json();
              assert.equal(body.keyTest.ok, false);
              assert.equal(body.keyTest.status, status);
              assert.match(body.keyTest.detail, /raw-key-refusal-detail/);
              assert.deepEqual(body.phoneSystem, {
                status: "not_working",
                message: "Not working: calls can't come in or go out",
                contact: "Dana Support",
              });
              assert.equal(JSON.stringify(body.phoneSystem).includes("raw-key-refusal-detail"), false);
            }
          });

          // Timeout, network fault, 429 and 5xx while checking the key: unknown, no contact.
          await withEnv({ CC_SUPPORT_CONTACT: "Dana Support" }, async () => {
            for (const status of [0, 429, 500, 504]) {
              fake.failNext({
                method: "GET",
                pathIncludes: "/phone_numbers",
                status,
                title: "Temporary failure",
                detail: "raw-key-check-failure",
              });
              const res = await setupGET(req(url, { cookie: admin.cookie }));
              assert.equal(res.status, 200);
              const body = await res.json();
              assert.equal(body.keyTest.ok, false);
              assert.deepEqual(body.phoneSystem, {
                status: "unknown",
                message: "Can't check the phone system right now. Calls may still work.",
                contact: null,
              });
              assert.equal(JSON.stringify(body.phoneSystem).includes("raw-key-check-failure"), false);
              assert.equal(JSON.stringify(body.phoneSystem).includes("Dana Support"), false);
            }
          });

          // The lists cannot be read after the key check passes: timeout, network fault, 429, 5xx are unknown.
          await withEnv({ CC_SUPPORT_CONTACT: "Dana Support" }, async () => {
            for (const status of [0, 429, 500, 503]) {
              fake.failNext({
                method: "GET",
                pathIncludes: "/call_control_applications",
                status,
                title: "Internal error",
                detail: "raw-list-failure-detail",
              });
              const res = await setupGET(req(url, { cookie: admin.cookie }));
              assert.equal(res.status, 200);
              const body = await res.json();
              assert.equal(body.keyTest.ok, true);
              assert.deepEqual(body.phoneNumbers, []);
              assert.deepEqual(body.callControlApplications, []);
              assert.equal(body.agentEndpointCheck, null);
              assert.deepEqual(body.phoneSystem, {
                status: "unknown",
                message: "Can't check the phone system right now. Calls may still work.",
                contact: null,
              });
              assert.equal(JSON.stringify(body.phoneSystem).includes("raw-list-failure-detail"), false);
              assert.equal(JSON.stringify(body.phoneSystem).includes("Dana Support"), false);
            }
          });

          // A refused key while reading the lists is still not working.
          await withEnv({ CC_SUPPORT_CONTACT: "Dana Support" }, async () => {
            fake.failNext({
              method: "GET",
              pathIncludes: "/call_control_applications",
              status: 403,
              title: "Forbidden",
              detail: "raw-list-refusal",
            });
            const res = await setupGET(req(url, { cookie: admin.cookie }));
            const body = await res.json();
            assert.deepEqual(body.phoneSystem, {
              status: "not_working",
              message: "Not working: calls can't come in or go out",
              contact: "Dana Support",
            });
          });

          // Number now sits on another connection.
          await closeApp();
          app = await openTestApp({
            connectionId: "app_fake_cc",
            fromNumber: "+12127654321",
          });
          await resetAuth();
          const admin2 = await signedInUser({ username: "phone.system.live2", role: "admin" });
          await withEnv({ CC_SUPPORT_CONTACT: "Dana Support" }, async () => {
            const res = await setupGET(req(url, { cookie: admin2.cookie }));
            const body = await res.json();
            assert.equal(body.mode, "live");
            assert.deepEqual(body.phoneSystem, {
              status: "partly_working",
              message: "Partly working: the number customers see isn't connected",
              contact: "Dana Support",
            });
          });
        } finally {
          await closeApp();
          await resetAuth();
        }
      },
    );
  } finally {
    await fake.close();
  }
});

async function liveSetupWith(fake, settings, fn) {
  await withEnv(
    {
      TELNYX_API_KEY: "fake-key-phone-system-test",
      TELNYX_PUBLIC_KEY: "fake-public-key",
      TELNYX_API_BASE_URL: fake.url,
      TELNYX_CONNECTION_ID: undefined,
      TELNYX_FROM_NUMBER: undefined,
      CC_SUPPORT_CONTACT: undefined,
    },
    async () => {
      await resetAuth();
      await openTestApp(settings);
      try {
        const admin = await signedInUser({ username: "phone.system.lookup", role: "admin" });
        const url = "http://127.0.0.1:3100/api/telnyx/setup";
        await fn({
          url,
          get: async () =>
            (await setupGET(req(url, { cookie: admin.cookie }))).json(),
        });
      } finally {
        await closeApp();
        await resetAuth();
      }
    },
  );
}

test("setup GET looks up the chosen number and application by themselves when a list omits them", async () => {
  const fake = await createFakeTelnyxServer({
    numbers: [NUMBER],
    applications: [APP],
    omitNumbersFromList: [NUMBER.phone_number],
    omitApplicationsFromList: [APP.id],
  });
  try {
    await liveSetupWith(
      fake,
      { connectionId: APP.id, fromNumber: NUMBER.phone_number },
      async ({ get }) => {
        const body = await get();
        assert.deepEqual(body.phoneSystem, {
          status: "working",
          message: "Working",
          contact: null,
        });
        assert.equal(body.phoneNumbers.length, 1);
        assert.equal(body.phoneNumbers[0].phone_number, NUMBER.phone_number);
        assert.equal(body.callControlApplications.length, 1);
        assert.equal(body.callControlApplications[0].id, APP.id);
        assert.ok(
          fake.requests.some(
            (item) =>
              item.path === "/v2/phone_numbers" &&
              String(item.query["filter[phone_number]"] || "") === NUMBER.phone_number,
          ),
          "number looked up by itself",
        );
        assert.ok(
          fake.requests.some(
            (item) => item.path === `/v2/call_control_applications/${APP.id}`,
          ),
          "application looked up by itself",
        );
      },
    );
  } finally {
    await fake.close();
  }
});

test("setup GET pages through numbers and applications beyond the first page", async () => {
  const fillers = Array.from({ length: 55 }, (_, index) => ({
    id: `app_fill_${index}`,
    application_name: `Filler ${index}`,
    webhook_event_url: `https://fill${index}.example.test/hook`,
  }));
  const fillerNumbers = Array.from({ length: 55 }, (_, index) => ({
    id: `num_fill_${index}`,
    phone_number: `+1212555${String(1000 + index)}`,
    status: "active",
    connection_id: "app_fill_0",
    connection_name: "Filler 0",
  }));
  const fake = await createFakeTelnyxServer({
    numbers: [...fillerNumbers, NUMBER],
    applications: [...fillers, APP],
  });
  try {
    await liveSetupWith(
      fake,
      { connectionId: APP.id, fromNumber: NUMBER.phone_number },
      async ({ get }) => {
        const body = await get();
        assert.deepEqual(body.phoneSystem, {
          status: "working",
          message: "Working",
          contact: null,
        });
        assert.equal(body.phoneNumbers.length, 56);
        assert.equal(body.callControlApplications.length, 56);
        assert.ok(body.callControlApplications.some((item) => item.id === APP.id));
        assert.ok(body.phoneNumbers.some((item) => item.phone_number === NUMBER.phone_number));
        for (const path of ["/v2/phone_numbers", "/v2/call_control_applications"]) {
          assert.ok(
            fake.requests.some(
              (item) => item.path === path && item.query["page[number]"] === "2",
            ),
            `${path} read page 2`,
          );
        }
      },
    );
  } finally {
    await fake.close();
  }
});

test("setup GET treats a failed chosen-number or application lookup as unknown, not disconnected", async () => {
  const numberFake = await createFakeTelnyxServer({
    numbers: [NUMBER],
    applications: [APP],
    omitNumbersFromList: [NUMBER.phone_number],
  });
  try {
    await liveSetupWith(
      numberFake,
      { connectionId: APP.id, fromNumber: NUMBER.phone_number },
      async ({ get }) => {
        numberFake.failNext({
          method: "GET",
          pathIncludes: "/phone_numbers",
          queryIncludes: "filter[phone_number]",
          status: 503,
          title: "Temporary failure",
          detail: "raw-lookup-failure",
        });
        const body = await get();
        assert.deepEqual(body.phoneSystem, {
          status: "unknown",
          message: "Can't check the phone system right now. Calls may still work.",
          contact: null,
        });
      },
    );
  } finally {
    await numberFake.close();
  }

  const appFake = await createFakeTelnyxServer({
    numbers: [NUMBER],
    applications: [APP],
    omitApplicationsFromList: [APP.id],
  });
  try {
    await liveSetupWith(
      appFake,
      { connectionId: APP.id, fromNumber: NUMBER.phone_number },
      async ({ get }) => {
        appFake.failNext({
          method: "GET",
          pathIncludes: `/call_control_applications/${APP.id}`,
          status: 0,
          title: "Network fault",
        });
        const body = await get();
        assert.deepEqual(body.phoneSystem, {
          status: "unknown",
          message: "Can't check the phone system right now. Calls may still work.",
          contact: null,
        });
      },
    );
  } finally {
    await appFake.close();
  }
});

test("setup GET tells a missing application apart from an unavailable lookup", async () => {
  const fake = await createFakeTelnyxServer({
    numbers: [NUMBER],
    applications: [APP],
  });
  try {
    await liveSetupWith(
      fake,
      { connectionId: "app_missing", fromNumber: NUMBER.phone_number },
      async ({ get }) => {
        const body = await get();
        assert.equal(body.phoneSystem.status, "not_working");
        assert.equal(body.phoneSystem.message, "Not working: calls can't come in or go out");
        assert.ok(
          fake.requests.some((item) => item.path === "/v2/call_control_applications/app_missing"),
        );
      },
    );
  } finally {
    await fake.close();
  }
});
