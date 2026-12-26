import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { readFile } from "node:fs/promises";

process.env.CC_LOCAL_DB_PATH = ":memory:";
delete process.env.TELNYX_API_KEY;
delete process.env.TELNYX_PUBLIC_KEY;
delete process.env.TELNYX_API_BASE_URL;
delete process.env.TELNYX_CONNECTION_ID;
delete process.env.CC_RECORDING_BUCKET;
delete process.env.CC_RECORDING_REGION;
delete process.env.CC_RECORDING_ENDPOINT;

const { sql } = await import("../lib/db.mjs");
const { createFakeTelnyxServer } = await import("../tools/fake-telnyx/server.mjs");
const { OPERATOR_COOKIE } = await import("../lib/operator-gate.mjs");
const { createUser, createUserSession } = await import("../lib/auth.mjs");
const {
  saveRecordingSettings,
  getRecordingSettings,
  setRecordingStorageSettingCheckForTests,
} = await import("../lib/recording/settings.mjs");
const { recordingForCall } = await import("../lib/recording/calls.mjs");
const { startTestRecording } = await import("./helpers/recording-fixture.mjs");
const { recordingSettingsRecord } = await import("../lib/recording/due-hook.mjs");
const {
  ensureRuntime,
  resetRuntimeForTests,
  handleVoiceWebhook,
  readCenterRecords,
} = await import("./helpers/center-harness.mjs");
const { signedInCookie } = await import("./helpers/person.mjs");

async function refreshRecordingNoticeSetting() {
  const app = await ensureRuntime();
  const record = recordingSettingsRecord(await getRecordingSettings(process.env));
  await app.submit({
    type: "recording.settings",
    internal: true,
    recordCalls: record.recordCalls,
    noticeText: record.noticeText,
  });
}

async function recordingSettingsRecordNow() {
  return (await readCenterRecords())["recording:settings"] ?? null;
}
const { POST: settingsPOST, GET: settingsGET } = await import(
  "../app/api/recordings/settings/route.js"
);
const { GET: listGET } = await import("../app/api/recordings/route.js");

const BUCKET_ENV = {
  CC_RECORDING_BUCKET: "care-bucket",
  CC_RECORDING_REGION: "us-central-1",
  CC_RECORDING_ENDPOINT: "https://storage.example",
  TELNYX_API_KEY: "test-key",
};

const MISSING_SENTENCE =
  "Recording isn't set up on this system yet. Tell the person who installed this system.";
const UNCHECKED_SENTENCE =
  "The phone system could not be checked just now. Try again.";

const COOKIE = (token) => `${OPERATOR_COOKIE}=${encodeURIComponent(token)}`;

function req(url, { method = "GET", cookie, headers = {}, body } = {}) {
  const all = { host: "127.0.0.1:3100", "content-type": "application/json", ...headers };
  if (cookie) all.cookie = cookie;
  return new Request(url, {
    method,
    headers: all,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

async function makeAdmin(username = "storage.admin") {
  const cookie = await signedInCookie({ username, role: "admin", displayName: username });
  return { cookie };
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
      for (const [key, value] of Object.entries(previous)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    });
}

async function withFakeTelnyx(fn) {
  const fake = await createFakeTelnyxServer();
  try {
    return await withEnv(
      {
        ...BUCKET_ENV,
        TELNYX_API_KEY: "test-key",
        TELNYX_API_BASE_URL: fake.url,
        TELNYX_CONNECTION_ID: "",
      },
      () => fn(fake),
    );
  } finally {
    await fake.close();
  }
}

async function resetAll() {
  setRecordingStorageSettingCheckForTests(null);
  await resetRuntimeForTests();
  await sql("delete from call_recordings");
  await sql("delete from recording_settings");
  await sql("delete from telnyx_settings");
  await sql("delete from audit_log");
  await sql("delete from users");
  await sql("delete from auth_sessions");
}

async function setConnection(connectionId) {
  await sql(
    `insert into telnyx_settings (id, connection_id) values ('main', $1)
     on conflict (id) do update set connection_id = excluded.connection_id`,
    [connectionId],
  );
}

function storageConfig({
  bucket = "care-bucket",
  backend = "s3-generic",
  secret = "not-returned-by-telnyx",
} = {}) {
  return {
    backend,
    configuration: {
      backend,
      bucket,
      region: "us-central-1",
      endpoint: "https://storage.example",
      aws_access_key_id: "test-key",
      aws_secret_access_key: secret,
    },
  };
}

async function refusal(promise) {
  let caught = null;
  try {
    await promise;
  } catch (error) {
    caught = error;
  }
  assert.ok(caught, "expected the save to be refused");
  return caught;
}

function voiceEvent(eventId, eventType, payload) {
  return { data: { id: eventId, event_type: eventType, payload } };
}

test("switching recording on asks Telnyx for the voice app storage setting and refuses unless it is s3-generic and names our bucket", async () => {
  await resetAll();
  await withFakeTelnyx(async (fake) => {
    await setConnection("conn_fake_qa_0001");
    // Environment fallback must not override the saved voice app connection id.
    process.env.TELNYX_CONNECTION_ID = "conn_from_env_not_used";

    const missing = await refusal(saveRecordingSettings({ recordCalls: true }, { env: process.env }));
    assert.equal(missing.status, 409);
    assert.equal(missing.code, "RECORDING_STORAGE_MISSING");
    assert.equal(missing.message, MISSING_SENTENCE);
    assert.equal((await getRecordingSettings(process.env)).recordCalls, false);

    const gets = fake.requests.filter(
      (item) => item.method === "GET" && item.path === "/v2/custom_storage_credentials/conn_fake_qa_0001",
    );
    assert.equal(gets.length, 1);
    assert.equal(gets[0].authorization, "Bearer test-key");

    fake.setStorageCredential("conn_fake_qa_0001", storageConfig({ backend: "gcs" }));
    const wrongBackend = await refusal(saveRecordingSettings({ recordCalls: true }, { env: process.env }));
    assert.equal(wrongBackend.message, MISSING_SENTENCE);
    assert.equal(wrongBackend.status, 409);

    fake.setStorageCredential(
      "conn_fake_qa_0001",
      storageConfig({ bucket: "some-other-bucket" }),
    );
    const wrongBucket = await refusal(saveRecordingSettings({ recordCalls: true }, { env: process.env }));
    assert.equal(wrongBucket.message, MISSING_SENTENCE);

    const sentinel = "storage-key-must-not-appear-123";
    fake.setStorageCredential("conn_fake_qa_0001", storageConfig({ secret: sentinel }));
    const saved = await saveRecordingSettings({ recordCalls: true }, { env: process.env });
    assert.equal(saved.recordCalls, true);
    assert.equal(JSON.stringify(saved).includes(sentinel), false);

    const afterOn = fake.requests.filter(
      (item) => item.method === "GET" && item.path === "/v2/custom_storage_credentials/conn_fake_qa_0001",
    ).length;
    assert.equal(afterOn, 4, "one GET per switching-on attempt");

    // Changes while already on, and switching off, never ask Telnyx.
    await saveRecordingSettings({ retentionDays: 14 }, { env: process.env });
    const off = await saveRecordingSettings({ recordCalls: false }, { env: process.env });
    assert.equal(off.recordCalls, false);
    await saveRecordingSettings({ recordCalls: false, noticeEnabled: true }, { env: process.env });
    assert.equal(
      fake.requests.filter(
        (item) => item.method === "GET" && item.path === "/v2/custom_storage_credentials/conn_fake_qa_0001",
      ).length,
      afterOn,
    );

    // Switching on again checks again.
    await saveRecordingSettings({ recordCalls: true }, { env: process.env });
    assert.equal(
      fake.requests.filter(
        (item) => item.method === "GET" && item.path === "/v2/custom_storage_credentials/conn_fake_qa_0001",
      ).length,
      afterOn + 1,
    );
    // No request went to a different connection id.
    assert.equal(
      fake.requests.some((item) => item.path.includes("conn_from_env_not_used")),
      false,
    );

    // Without a saved connection id the env voice app connection id is used.
    await saveRecordingSettings({ recordCalls: false }, { env: process.env });
    await sql("delete from telnyx_settings");
    process.env.TELNYX_CONNECTION_ID = "conn_fake_env_0002";
    fake.setStorageCredential("conn_fake_env_0002", storageConfig());
    const envSaved = await saveRecordingSettings({ recordCalls: true }, { env: process.env });
    assert.equal(envSaved.recordCalls, true);
    assert.ok(
      fake.requests.some(
        (item) => item.method === "GET" && item.path === "/v2/custom_storage_credentials/conn_fake_env_0002",
      ),
    );
  });
});

test("switching recording on refuses with could not be checked, try again when Telnyx is unreachable or errors", async () => {
  await resetAll();
  await withFakeTelnyx(async (fake) => {
    await setConnection("conn_fake_qa_0001");
    fake.failNext({
      method: "GET",
      pathIncludes: "/custom_storage_credentials/",
      status: 503,
      title: "Service Unavailable",
      detail: "sensitive detail must not be shown",
    });
    const errored = await refusal(saveRecordingSettings({ recordCalls: true }, { env: process.env }));
    assert.equal(errored.status, 409);
    assert.equal(errored.code, "RECORDING_STORAGE_CHECK_FAILED");
    assert.equal(errored.message, UNCHECKED_SENTENCE);
    assert.equal(errored.message.includes("sensitive detail"), false);
    assert.equal((await getRecordingSettings(process.env)).recordCalls, false);

    // Network connection refused.
    await withEnv({ TELNYX_API_BASE_URL: "http://127.0.0.1:1/v2" }, async () => {
      const unreachable = await refusal(
        saveRecordingSettings({ recordCalls: true }, { env: process.env }),
      );
      assert.equal(unreachable.status, 409);
      assert.equal(unreachable.message, UNCHECKED_SENTENCE);
    });
    assert.equal((await getRecordingSettings(process.env)).recordCalls, false);
  });
});

test("the storage GET answer and our errors and logs never contain a key", async () => {
  await resetAll();
  const secret = "SUPERSECRETKEY-do-not-log-987";
  let mode = "good";
  const requests = [];
  const server = createServer((req, res) => {
    requests.push({ method: req.method, path: req.url, authorization: req.headers.authorization ?? null });
    const body =
      mode === "good"
        ? {
            data: {
              backend: "s3-generic",
              configuration: {
                backend: "s3-generic",
                bucket: "care-bucket",
                aws_access_key_id: "ACCESSKEY-do-not-log-555",
                aws_secret_access_key: secret,
                credentials: secret,
                aws_secret_access_key_id: "OTHERKEY-do-not-log-321",
              },
            },
            connection_id: "conn_fake_qa_0001",
            record_type: "custom_storage_credentials",
          }
        : {
            data: {
              backend: "s3-generic",
              configuration: {
                backend: "s3-generic",
                bucket: "foreign-bucket",
                aws_secret_access_key: secret,
                aws_access_key_id: "ACCESSKEY-do-not-log-555",
              },
            },
            connection_id: "conn_fake_qa_0001",
            record_type: "custom_storage_credentials",
          };
    const text = JSON.stringify(body);
    res.writeHead(200, { "content-type": "application/json" });
    res.end(text);
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const lines = [];
  const originalLog = console.log;
  const originalError = console.error;
  console.log = (...args) => lines.push(args.map(String).join(" "));
  console.error = (...args) => lines.push(args.map(String).join(" "));
  try {
    await withEnv(
      {
        ...BUCKET_ENV,
        TELNYX_API_KEY: "test-key",
        TELNYX_API_BASE_URL: `http://127.0.0.1:${server.address().port}/v2`,
        TELNYX_CONNECTION_ID: "",
      },
      async () => {
        await sql("delete from telnyx_settings");
        await setConnection("conn_fake_qa_0001");
        const saved = await saveRecordingSettings({ recordCalls: true }, { env: process.env });
        assert.equal(saved.recordCalls, true);
        assert.equal(JSON.stringify(saved).includes(secret), false);
        assert.equal(JSON.stringify(saved).includes("ACCESSKEY"), false);
        await saveRecordingSettings({ recordCalls: false }, { env: process.env });
        mode = "foreign";
        const refused = await refusal(
          saveRecordingSettings({ recordCalls: true }, { env: process.env }),
        );
        assert.equal(refused.message, MISSING_SENTENCE);
        assert.equal(refused.message.includes(secret), false);
      },
    );
  } finally {
    console.log = originalLog;
    console.error = originalError;
    await new Promise((resolve) => server.close(resolve));
  }
  assert.equal(requests.length, 2);
  assert.equal(requests[0].method, "GET");
  assert.equal(requests[0].path, "/v2/custom_storage_credentials/conn_fake_qa_0001");
  assert.equal(requests[0].authorization, "Bearer test-key");
  const combined = lines.join("\n");
  assert.equal(combined.includes(secret), false);
  assert.equal(combined.includes("ACCESSKEY"), false);
  assert.equal(combined.includes("OTHERKEY"), false);
});

test("the settings API and page show the refusal sentence and keep recording off", async () => {
  await resetAll();
  await withFakeTelnyx(async (fake) => {
    await setConnection("conn_fake_qa_0001");
    const admin = await makeAdmin();
    const refused = await settingsPOST(
      req("http://127.0.0.1:3100/api/recordings/settings", {
        method: "POST",
        cookie: admin.cookie,
        body: { recordCalls: true },
      }),
    );
    assert.equal(refused.status, 409);
    const refusedBody = await refused.json();
    assert.equal(refusedBody.error, MISSING_SENTENCE);
    assert.equal(refusedBody.code, "RECORDING_STORAGE_MISSING");

    const after = await settingsGET(
      req("http://127.0.0.1:3100/api/recordings/settings", { cookie: admin.cookie }),
    );
    assert.equal(after.status, 200);
    assert.equal((await after.json()).settings.recordCalls, false);

    // The settings page shows the server's refusal sentence in its error alert.
    const component = await readFile("components/workspace/Recording.jsx", "utf8");
    assert.match(
      component,
      /setError\(e\?\.detail \|\| e\?\.message \|\| "Recording settings could not be saved\."\)/,
    );
    assert.match(component, /role="alert"/);

    fake.setStorageCredential("conn_fake_qa_0001", storageConfig());
    const ok = await settingsPOST(
      req("http://127.0.0.1:3100/api/recordings/settings", {
        method: "POST",
        cookie: admin.cookie,
        body: { recordCalls: true },
      }),
    );
    assert.equal(ok.status, 200);
    assert.equal((await ok.json()).settings.recordCalls, true);
  });
});

test("a saved webhook naming another place deletes only our recording id at Telnyx, fails it, switches recording off and shows the admin warning", async () => {
  await resetAll();
  await withFakeTelnyx(async (fake) => {
    await setConnection("conn_fake_qa_0001");
    fake.setStorageCredential("conn_fake_qa_0001", storageConfig());
    await ensureRuntime();
    const savedSettings = await saveRecordingSettings({ recordCalls: true }, { env: process.env });
    assert.equal(savedSettings.recordCalls, true);
    await refreshRecordingNoticeSetting();
    assert.equal((await recordingSettingsRecordNow())?.recordCalls, true);

    const started = await startTestRecording({
      callId: "call-foreign-bucket",
      customerCallControlId: "cc-foreign-1",
      callLegId: "leg-foreign-1",
      env: process.env,
    });
    assert.equal(started.ok, true);
    const row = (await sql("select * from call_recordings where call_id = $1", ["call-foreign-bucket"]))[0];

    const before = fake.requests.length;
    const result = await handleVoiceWebhook(
      voiceEvent("evt-foreign-bucket-1", "call.recording.saved", {
        client_state: row.client_state,
        recording_id: "telnyx-rec-foreign-1",
        call_leg_id: "leg-foreign-1",
        call_session_id: "sess-foreign-1",
        recording_started_at: "2026-12-24T10:00:00.000Z",
        recording_ended_at: "2026-12-24T10:00:10.000Z",
        recording_urls: { wav: "s3://some-other-bucket/recordings/foreign-1.wav" },
      }),
    );
    assert.equal(result.ok, true);
    assert.equal(result.failed, true);
    assert.equal(result.recordingDisabled, true);

    const webhookRequests = fake.requests.slice(before).filter((item) => item.method === "DELETE" || item.method === "GET");
    const deletes = webhookRequests.filter((item) => item.method === "DELETE");
    assert.equal(deletes.length, 1);
    assert.equal(deletes[0].path, "/v2/recordings/telnyx-rec-foreign-1");
    assert.equal(
      webhookRequests.some((item) => item.method === "GET" && item.path.includes("/recordings")),
      false,
      "never list or look up any other recording",
    );

    const shape = await recordingForCall("call-foreign-bucket");
    assert.equal(shape.status, "failed");
    assert.match(shape.failure_reason, /configured bucket/i);
    assert.match(shape.failure_reason, /turned off/i);
    assert.equal(shape.playable, false);
    const stored = (await sql("select * from call_recordings where id = $1", [row.id]))[0];
    assert.equal(stored.bucket_path, null);
    assert.equal(stored.recording_id, "telnyx-rec-foreign-1");

    assert.equal((await getRecordingSettings(process.env)).recordCalls, false);
    assert.equal((await recordingSettingsRecordNow())?.recordCalls, false);
    const noNewStart = await startTestRecording({
      callId: "call-after-foreign",
      customerCallControlId: "cc-after-foreign",
      env: process.env,
    });
    assert.equal(noNewStart.skipped, true);
    assert.equal(noNewStart.reason, "recording_off");
    assert.equal(
      (await sql("select id from call_recordings where call_id = 'call-after-foreign'")).length,
      0,
    );

    const admin = await makeAdmin();
    const list = await listGET(
      req("http://127.0.0.1:3100/api/recordings", { cookie: admin.cookie }),
    );
    assert.equal(list.status, 200);
    const listed = (await list.json()).recordings.find((item) => item.id === row.id);
    assert.equal(listed.status, "failed");
    assert.match(listed.failure_reason, /configured bucket/i);
    assert.match(listed.failure_reason, /turned off/i);
  });
});

test("a foreign https saved link also switches recording off, and a refused Telnyx delete still fails it and stops new recordings", async () => {
  await resetAll();
  await withFakeTelnyx(async (fake) => {
    await setConnection("conn_fake_qa_0001");
    fake.setStorageCredential("conn_fake_qa_0001", storageConfig());
    await ensureRuntime();
    await saveRecordingSettings({ recordCalls: true }, { env: process.env });
    await refreshRecordingNoticeSetting();

    const started = await startTestRecording({
      callId: "call-foreign-https",
      customerCallControlId: "cc-foreign-https",
      callLegId: "leg-foreign-https",
      env: process.env,
    });
    assert.equal(started.ok, true);
    const row = (await sql("select * from call_recordings where call_id = $1", ["call-foreign-https"]))[0];

    fake.failNext({
      method: "DELETE",
      pathIncludes: "/recordings/telnyx-rec-foreign-https",
      status: 500,
      title: "Internal Server Error",
      detail: "delete failed",
    });
    const result = await handleVoiceWebhook(
      voiceEvent("evt-foreign-https-1", "call.recording.saved", {
        client_state: row.client_state,
        recording_id: "telnyx-rec-foreign-https",
        recording_urls: { wav: "https://example.invalid/elsewhere.wav" },
      }),
    );
    assert.equal(result.ok, true);
    assert.equal(result.failed, true);
    assert.equal(result.recordingDisabled, true);
    assert.ok(
      fake.requests.some(
        (item) => item.method === "DELETE" && item.path === "/v2/recordings/telnyx-rec-foreign-https",
      ),
    );
    const shape = await recordingForCall("call-foreign-https");
    assert.equal(shape.status, "failed");
    assert.match(shape.failure_reason, /configured bucket/i);
    assert.equal((await getRecordingSettings(process.env)).recordCalls, false);
    assert.equal((await recordingSettingsRecordNow())?.recordCalls, false);
    const next = await startTestRecording({
      callId: "call-after-foreign-https",
      customerCallControlId: "cc-after-foreign-https",
      env: process.env,
    });
    assert.equal(next.skipped, true);
    assert.equal(next.reason, "recording_off");
  });
});
