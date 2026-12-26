import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { phoneSystemStatus } from "../lib/phone-system.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SCRIPT = path.join(ROOT, "scripts/phone-system.mjs");
const OPERATOR_PASSWORD = "practice-operator-pass-123";
const PERSON_PASSWORD = "practice-person-pass-456";
const OPERATOR_COOKIE = "cc_operator_session=practice-operator-cookie";
const PERSON_COOKIE = "cc_access_session=practice-person-cookie";

function defaultState(overrides = {}) {
  return {
    mode: "demo",
    signatureEnforced: false,
    connectionId: "",
    fromNumber: "",
    keyTest: null,
    phoneNumbers: [],
    callControlApplications: [],
    agentEndpoint: "",
    agentEndpointCheck: { endpoint: "", ok: true, code: null, message: "" },
    supportContact: "",
    warning: null,
    personLogin404: false,
    activeRun: null,
    setupPosts: [],
    testRunPosts: [],
    settingsPosts: [],
    recordingSettings: {
      recordCalls: true,
      transcriptsEnabled: true,
      transcribeEngine: "deepgram/nova-3-medical",
      transcribeEngines: [
        { id: "deepgram/nova-3-medical", name: "Deepgram Nova-3 Medical" },
        { id: "omi-health/omi-med-stt-v1", name: "Omi Health Medical STT" },
      ],
      retentionDays: 30,
      canRecord: true,
    },
    operatorLogins: 0,
    personLogins: 0,
    ...overrides,
  };
}

async function startPractice(overrides = {}) {
  const state = defaultState(overrides);
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const raw = Buffer.concat(chunks).toString("utf8");
    let body = null;
    try {
      body = raw ? JSON.parse(raw) : null;
    } catch {}
    const url = new URL(req.url, "http://127.0.0.1");
    const send = (status, json, headers = {}) => {
      const text = JSON.stringify(json);
      res.writeHead(status, {
        "content-type": "application/json",
        "content-length": Buffer.byteLength(text),
        ...headers,
      });
      res.end(text);
    };
    const cookie = String(req.headers.cookie || "");
    const signedIn = cookie.includes(OPERATOR_COOKIE) || cookie.includes(PERSON_COOKIE);

    if (req.method === "POST" && url.pathname === "/__login") {
      if (state.personLogin404) {
        send(404, { error: "not found" });
        return;
      }
      const form = new URLSearchParams(raw);
      if (form.get("password") !== OPERATOR_PASSWORD) {
        res.writeHead(401, { "content-type": "text/plain" });
        res.end("Wrong password.");
        return;
      }
      state.operatorLogins += 1;
      res.writeHead(303, {
        location: "/",
        "set-cookie": `${OPERATOR_COOKIE}; Path=/; HttpOnly; SameSite=Lax`,
      });
      res.end();
      return;
    }

    if (req.method === "POST" && url.pathname === "/api/auth/sign-in") {
      if (body?.username !== "installer" || body?.password !== PERSON_PASSWORD) {
        send(401, { error: "Wrong username or password." });
        return;
      }
      state.personLogins += 1;
      send(200, { ok: true, next: "workspace" }, {
        "set-cookie": `${PERSON_COOKIE}; Path=/; HttpOnly; SameSite=Lax`,
      });
      return;
    }

    if (!signedIn) {
      send(401, { error: "unauthorized" });
      return;
    }

    if (url.pathname === "/api/telnyx/setup" && req.method === "GET") {
      const apps = state.callControlApplications;
      const numbers = state.phoneNumbers;
      const keyRefused =
        state.keyTest?.ok === false &&
        [401, 403].includes(Number(state.keyTest.status));
      const lookupFailed =
        (state.keyTest?.ok === false && !keyRefused) ||
        state.numbersReadable === false;
      const phoneSystem = phoneSystemStatus({
        mode: state.mode,
        keyRefused,
        lookupFailed,
        signatureEnforced: state.signatureEnforced,
        connectionId: state.connectionId,
        fromNumber: state.fromNumber,
        applications: apps,
        numbers,
        supportContact: state.supportContact,
      });
      send(200, {
        mode: state.mode,
        apiKeyConfigured: state.mode === "live",
        signatureEnforced: state.signatureEnforced,
        connectionId: state.connectionId,
        fromNumber: state.fromNumber,
        autoRing: true,
        agentEndpoint: state.agentEndpoint,
        keyTest: state.keyTest,
        phoneNumbers: numbers,
        callControlApplications: apps,
        agentEndpointCheck: state.agentEndpointCheck,
        phoneSystem,
        warning: state.warning,
      });
      return;
    }

    if (url.pathname === "/api/telnyx/setup" && req.method === "POST") {
      state.setupPosts.push(body);
      if (body?.connectionId !== undefined) state.connectionId = body.connectionId;
      send(200, { ok: true });
      return;
    }

    if (url.pathname === "/api/recordings/settings" && req.method === "GET") {
      send(200, { settings: state.recordingSettings });
      return;
    }

    if (url.pathname === "/api/recordings/settings" && req.method === "POST") {
      state.settingsPosts.push(body);
      if (body?.transcribeEngine !== undefined) {
        state.recordingSettings = { ...state.recordingSettings, transcribeEngine: body.transcribeEngine };
      }
      send(200, { settings: state.recordingSettings });
      return;
    }

    if (url.pathname === "/api/test-run" && req.method === "POST") {
      state.testRunPosts.push(body);
      if (body?.action === "start") {
        if (state.activeRun) {
          send(409, { error: "A test run is already on." });
          return;
        }
        const now = Date.now();
        state.activeRun = {
          active: true,
          id: "test_practice_1",
          startedAt: new Date(now).toISOString(),
          expiresAt: new Date(now + (body.minutes ?? 120) * 60_000).toISOString(),
          maxCalls: body.maxCalls ?? 30,
          callsUsed: 0,
        };
        send(200, { testRun: state.activeRun });
        return;
      }
      if (body?.action === "stop") {
        if (!state.activeRun) {
          send(409, { error: "No test run is on." });
          return;
        }
        state.activeRun = null;
        send(200, { testRun: { active: false } });
        return;
      }
      send(400, { error: "Choose start or stop." });
      return;
    }

    send(404, { error: "not_found" });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const url = `http://127.0.0.1:${server.address().port}`;
  return {
    url,
    state,
    close: () =>
      new Promise((resolve) => {
        server.closeAllConnections?.();
        server.close(resolve);
      }),
  };
}

function tempPasswordFile(value) {
  const dir = mkdtempSync(path.join(tmpdir(), "phone-system-cli-"));
  const file = path.join(dir, "password.txt");
  writeFileSync(file, `${value}\n`, { mode: 0o600 });
  chmodSync(file, 0o600);
  return { dir, file };
}

function runCli(args, env = {}) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [SCRIPT, ...args], {
      env: {
        PATH: process.env.PATH || "/usr/bin:/bin",
        HOME: process.env.HOME || tmpdir(),
        TMPDIR: process.env.TMPDIR || tmpdir(),
        ...env,
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => {
      stdout += chunk.toString("utf8");
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk.toString("utf8");
    });
    const timer = setTimeout(() => child.kill("SIGKILL"), 20000);
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({
        status: code,
        stdout,
        stderr,
        all: `${stdout}\n${stderr}`,
      });
    });
  });
}

const APP_A = {
  id: "app_cc",
  application_name: "Practice Call Control",
  webhook_event_url: "https://app.example.test/api/telnyx/voice/webhook",
};
const APP_B = {
  id: "app_other",
  application_name: "Other Call Control",
  webhook_event_url: "https://other.example.test/api/telnyx/voice/webhook",
};
const NUMBER = {
  id: "num_cc",
  phone_number: "+12028675300",
  status: "active",
  connection_id: "app_cc",
  connection_name: "Practice Call Control",
};

test("check explains practice mode and prints the old checks with details", async () => {
  const practice = await startPractice({
    mode: "demo",
    agentEndpoint: "+12025550123",
  });
  const pw = tempPasswordFile(OPERATOR_PASSWORD);
  try {
    const result = await runCli(["check", "--site", practice.url], {
      SOFTPHONE_PASSWORD_FILE: pw.file,
    });
    assert.equal(result.status, 0, result.all);
    assert.match(result.stdout, /Mode: practice/);
    assert.match(result.stdout, /Phone system: Practice mode: no real calls/);
    assert.match(result.stdout, /Voice API credentials: not checked in practice mode/);
    assert.match(result.stdout, /Number mapping: not set/);
    assert.match(
      result.stdout,
      new RegExp(`${practice.url}/api/telnyx/voice/webhook`),
    );
    assert.match(result.stdout, /Call Control applications \(0\):\n  none listed/);
    assert.match(result.stdout, /Phone numbers \(0\):\n  none listed/);
    assert.match(result.stdout, /Staff phone: allowed \(\+12025550123\); this does not prove the phone rings/);
    assert.equal(result.all.includes(OPERATOR_PASSWORD), false);
    assert.equal(result.all.includes("practice-operator-cookie"), false);
    assert.equal(practice.state.operatorLogins, 1);
  } finally {
    await practice.close();
    rmSync(pw.dir, { recursive: true, force: true });
  }
});

test("check reports a working live site with credentials, mapping, webhook, signatures, staff phone, applications and numbers", async () => {
  const practice = await startPractice({
    mode: "live",
    signatureEnforced: true,
    connectionId: APP_A.id,
    fromNumber: NUMBER.phone_number,
    keyTest: { ok: true },
    phoneNumbers: [NUMBER],
    callControlApplications: [APP_A, APP_B],
    agentEndpoint: "+12025550123",
    agentEndpointCheck: { endpoint: "+12025550123", ok: true, code: null, message: "" },
  });
  try {
    const result = await runCli(["check"], {
      SOFTPHONE_APP_URL: practice.url,
      CC_OPERATOR_PASSWORD: OPERATOR_PASSWORD,
    });
    assert.equal(result.status, 0, result.all);
    assert.match(result.stdout, /Mode: live/);
    assert.match(result.stdout, /Phone system: Working/);
    assert.match(result.stdout, /Voice API credentials: accepted/);
    assert.match(result.stdout, /Number mapping: matched \(\+12028675300 on Practice Call Control\)/);
    assert.match(result.stdout, /Voice webhook: listed \(delivery has not been tested\)/);
    assert.match(
      result.stdout,
      /Webhook address: https:\/\/app\.example\.test\/api\/telnyx\/voice\/webhook/,
    );
    assert.match(result.stdout, /Signature verification: enforced/);
    assert.match(result.stdout, /Staff phone: allowed \(\+12025550123\)/);
    assert.match(result.stdout, /Selected application: Practice Call Control \(app_cc\)/);
    assert.match(result.stdout, /Selected number: \+12028675300/);
    assert.match(result.stdout, /Call Control applications \(2\):/);
    assert.match(result.stdout, /app_cc {2}Practice Call Control {2}webhook: https:\/\/app\.example\.test/);
    assert.match(result.stdout, /app_other {2}Other Call Control/);
    assert.match(result.stdout, /Phone numbers \(1\):/);
    assert.match(result.stdout, /\+12028675300 {2}active {2}application: Practice Call Control \(app_cc\)/);
    assert.equal(result.all.includes(OPERATOR_PASSWORD), false);
    assert.equal(result.all.includes("practice-operator-cookie"), false);
  } finally {
    await practice.close();
  }
});

test("check prints the plain phone system problem and contact when something is wrong", async () => {
  const practice = await startPractice({
    mode: "live",
    signatureEnforced: false,
    connectionId: APP_A.id,
    fromNumber: "+12127654321",
    keyTest: { ok: false, status: 401 },
    phoneNumbers: [NUMBER],
    callControlApplications: [APP_A],
    supportContact: "Dana Support",
    agentEndpointCheck: null,
  });
  try {
    const result = await runCli(["check", "--site", practice.url], {
      CC_OPERATOR_PASSWORD: OPERATOR_PASSWORD,
    });
    assert.equal(result.status, 0, result.all);
    assert.match(
      result.stdout,
      /Phone system: Not working: calls can't come in or go out\. Tell Dana Support\./,
    );
    assert.match(result.stdout, /Voice API credentials: refused \(HTTP 401\)/);
    assert.match(result.stdout, /Signature verification: not enforced/);
    assert.match(result.stdout, /Staff phone: none saved/);
    assert.equal(result.stdout.includes("raw-key-refusal-detail"), false);
  } finally {
    await practice.close();
  }
});

test("check shows an unreadable phone system as unknown without a contact, and a number mismatch in plain words", async () => {
  const practice = await startPractice({
    mode: "live",
    signatureEnforced: true,
    connectionId: APP_A.id,
    fromNumber: NUMBER.phone_number,
    keyTest: { ok: true },
    numbersReadable: false,
    phoneNumbers: [],
    callControlApplications: [],
    supportContact: "Dana Support",
    warning: "TELNYX_PUBLIC_KEY is not set.",
  });
  try {
    const result = await runCli(["check", "--site", practice.url], {
      CC_OPERATOR_PASSWORD: OPERATOR_PASSWORD,
    });
    assert.equal(result.status, 0, result.all);
    assert.match(
      result.stdout,
      /Phone system: Can't check the phone system right now\. Calls may still work\.\n/,
    );
    assert.equal(result.stdout.includes("Tell Dana Support"), false);
    assert.match(result.stdout, /Warning: TELNYX_PUBLIC_KEY is not set\./);
  } finally {
    await practice.close();
  }

  const mismatch = await startPractice({
    mode: "live",
    signatureEnforced: true,
    connectionId: "app_missing",
    fromNumber: NUMBER.phone_number,
    keyTest: { ok: true },
    phoneNumbers: [NUMBER],
    callControlApplications: [APP_A],
  });
  try {
    const result = await runCli(["check", "--site", mismatch.url], {
      CC_OPERATOR_PASSWORD: OPERATOR_PASSWORD,
    });
    assert.equal(result.status, 0, result.all);
    assert.match(
      result.stdout,
      /Number mapping: mismatch \(\+12028675300 belongs to Practice Call Control, not app_missing\)/,
    );
  } finally {
    await mismatch.close();
  }
});

test("signing in as a person works with --username and a password file, never printing the password or cookie", async () => {
  const practice = await startPractice({
    mode: "live",
    signatureEnforced: true,
    connectionId: APP_A.id,
    fromNumber: NUMBER.phone_number,
    keyTest: { ok: true },
    phoneNumbers: [NUMBER],
    callControlApplications: [APP_A],
  });
  const pw = tempPasswordFile(PERSON_PASSWORD);
  try {
    const result = await runCli(
      ["check", "--site", practice.url, "--username", "installer", "--password-file", pw.file],
      {},
    );
    assert.equal(result.status, 0, result.all);
    assert.match(result.stdout, /Phone system: Working/);
    assert.equal(practice.state.personLogins, 1);
    assert.equal(practice.state.operatorLogins, 0);
    assert.equal(result.all.includes(PERSON_PASSWORD), false);
    assert.equal(result.all.includes("practice-person-cookie"), false);

    const wrong = await runCli(
      ["check", "--site", practice.url, "--username", "installer"],
      { CC_PASSWORD: "wrong-password-value" },
    );
    assert.equal(wrong.status, 1);
    assert.match(wrong.stderr, /refused that username and password \(HTTP 401\)/);
    assert.equal(wrong.all.includes("wrong-password-value"), false);
  } finally {
    await practice.close();
    rmSync(pw.dir, { recursive: true, force: true });
  }
});

test("person sign-in works from environment variables too", async () => {
  const practice = await startPractice({
    mode: "live",
    signatureEnforced: true,
    connectionId: APP_A.id,
    fromNumber: NUMBER.phone_number,
    keyTest: { ok: true },
    phoneNumbers: [NUMBER],
    callControlApplications: [APP_A],
  });
  const pw = tempPasswordFile(PERSON_PASSWORD);
  try {
    const result = await runCli(["check", "--site", practice.url], {
      CC_USERNAME: "installer",
      CC_PASSWORD_FILE: pw.file,
    });
    assert.equal(result.status, 0, result.all);
    assert.equal(practice.state.personLogins, 1);
    assert.match(result.stdout, /Phone system: Working/);
  } finally {
    await practice.close();
    rmSync(pw.dir, { recursive: true, force: true });
  }
});

test("wrong shared password and closed shared-password sign-in give plain errors without secrets", async () => {
  const practice = await startPractice();
  try {
    const wrong = await runCli(["check", "--site", practice.url], {
      CC_OPERATOR_PASSWORD: "not-the-password",
    });
    assert.equal(wrong.status, 1);
    assert.match(wrong.stderr, /refused that shared password \(HTTP 401\)/);
    assert.equal(wrong.all.includes("not-the-password"), false);
    assert.equal(wrong.all.includes("practice-operator-cookie"), false);
  } finally {
    await practice.close();
  }

  const personOnly = await startPractice({ personLogin404: true });
  try {
    const result = await runCli(["check", "--site", personOnly.url], {
      CC_OPERATOR_PASSWORD: OPERATOR_PASSWORD,
    });
    assert.equal(result.status, 1);
    assert.match(result.stderr, /uses person sign-in \(\/__login is 404\)/);
    assert.match(result.stderr, /--username/);
    assert.equal(result.all.includes(OPERATOR_PASSWORD), false);
  } finally {
    await personOnly.close();
  }
});

test("set-application refuses an unknown id without changing anything", async () => {
  const practice = await startPractice({
    mode: "live",
    signatureEnforced: true,
    connectionId: APP_A.id,
    fromNumber: NUMBER.phone_number,
    keyTest: { ok: true },
    phoneNumbers: [NUMBER],
    callControlApplications: [APP_A],
  });
  try {
    const result = await runCli(["set-application", "app_missing", "--site", practice.url], {
      CC_OPERATOR_PASSWORD: OPERATOR_PASSWORD,
    });
    assert.equal(result.status, 1);
    assert.match(
      result.stdout,
      /No Call Control application has id "app_missing" on this site\. Nothing was changed\. Known ids: app_cc/,
    );
    assert.deepEqual(practice.state.setupPosts, []);
    assert.equal(practice.state.connectionId, APP_A.id);
  } finally {
    await practice.close();
  }
});

test("set-application saves the chosen application and reports the refreshed phone system", async () => {
  const practice = await startPractice({
    mode: "live",
    signatureEnforced: true,
    connectionId: APP_A.id,
    fromNumber: NUMBER.phone_number,
    keyTest: { ok: true },
    phoneNumbers: [NUMBER],
    callControlApplications: [APP_A, APP_B],
  });
  try {
    const result = await runCli(["set-application", "app_other", "--site", practice.url], {
      CC_OPERATOR_PASSWORD: OPERATOR_PASSWORD,
    });
    assert.equal(result.status, 0, result.all);
    assert.deepEqual(practice.state.setupPosts, [{ connectionId: "app_other" }]);
    assert.equal(practice.state.connectionId, "app_other");
    assert.match(result.stdout, /Application set to Other Call Control \(app_other\)\./);
    assert.match(
      result.stdout,
      /Phone system: Partly working: the number customers see isn't connected\. Tell the person who installed this system\./,
    );
    assert.equal(result.all.includes("agentEndpoint"), false);
  } finally {
    await practice.close();
  }
});

test("transcript-engine with no id lists the saved engine and the offered ones without writing", async () => {
  const practice = await startPractice();
  try {
    const result = await runCli(["transcript-engine", "--site", practice.url], {
      CC_OPERATOR_PASSWORD: OPERATOR_PASSWORD,
    });
    assert.equal(result.status, 0, result.all);
    assert.match(result.stdout, /Transcript engine: Deepgram Nova-3 Medical \(deepgram\/nova-3-medical\)/);
    assert.match(result.stdout, /Available transcript engines \(2\):/);
    assert.match(result.stdout, /deepgram\/nova-3-medical {2}Deepgram Nova-3 Medical/);
    assert.match(result.stdout, /omi-health\/omi-med-stt-v1 {2}Omi Health Medical STT/);
    assert.deepEqual(practice.state.settingsPosts, []);
  } finally {
    await practice.close();
  }
});

test("transcript-engine refuses an unknown id without changing anything", async () => {
  const practice = await startPractice();
  try {
    const result = await runCli(["transcript-engine", "made-up/engine", "--site", practice.url], {
      CC_OPERATOR_PASSWORD: OPERATOR_PASSWORD,
    });
    assert.equal(result.status, 1);
    assert.match(
      result.stdout,
      /No transcript engine has id "made-up\/engine" on this site\. Nothing was changed\. Known ids: deepgram\/nova-3-medical, omi-health\/omi-med-stt-v1/,
    );
    assert.deepEqual(practice.state.settingsPosts, []);
    assert.equal(practice.state.recordingSettings.transcribeEngine, "deepgram/nova-3-medical");
  } finally {
    await practice.close();
  }
});

test("transcript-engine saves a valid id, sends only the engine, and reads it back", async () => {
  const practice = await startPractice();
  try {
    const result = await runCli(
      ["transcript-engine", "omi-health/omi-med-stt-v1", "--site", practice.url],
      { CC_OPERATOR_PASSWORD: OPERATOR_PASSWORD },
    );
    assert.equal(result.status, 0, result.all);
    assert.deepEqual(practice.state.settingsPosts, [{ transcribeEngine: "omi-health/omi-med-stt-v1" }]);
    assert.equal(practice.state.recordingSettings.transcribeEngine, "omi-health/omi-med-stt-v1");
    assert.match(result.stdout, /Transcript engine set to Omi Health Medical STT \(omi-health\/omi-med-stt-v1\)\./);
    assert.match(result.stdout, /Transcript engine: Omi Health Medical STT \(omi-health\/omi-med-stt-v1\)/);
    assert.equal(practice.state.recordingSettings.retentionDays, 30);
  } finally {
    await practice.close();
  }
});

test("test-run starts and stops through /api/test-run and reports the limit", async () => {
  const practice = await startPractice();
  try {
    const start = await runCli(
      ["test-run", "start", "--site", practice.url, "--minutes", "120", "--max-calls", "30"],
      { CC_OPERATOR_PASSWORD: OPERATOR_PASSWORD },
    );
    assert.equal(start.status, 0, start.all);
    assert.deepEqual(practice.state.testRunPosts, [
      { action: "start", minutes: 120, maxCalls: 30 },
    ]);
    assert.match(start.stdout, /Test calls are running until .+ \(.+Z\), up to 30 calls\./);
    assert.ok(practice.state.activeRun?.active);

    const again = await runCli(["test-run", "start", "--site", practice.url], {
      CC_OPERATOR_PASSWORD: OPERATOR_PASSWORD,
    });
    assert.equal(again.status, 1);
    assert.match(again.stderr, /A test run is already on\./);

    const stop = await runCli(["test-run", "stop", "--site", practice.url], {
      CC_OPERATOR_PASSWORD: OPERATOR_PASSWORD,
    });
    assert.equal(stop.status, 0, stop.all);
    assert.match(stop.stdout, /Test calls stopped\./);
    assert.equal(practice.state.activeRun, null);

    const stopAgain = await runCli(["test-run", "stop", "--site", practice.url], {
      CC_OPERATOR_PASSWORD: OPERATOR_PASSWORD,
    });
    assert.equal(stopAgain.status, 1);
    assert.match(stopAgain.stderr, /No test run is on\./);
  } finally {
    await practice.close();
  }
});

test("check says a temporary key failure is unknown and reports the check failed", async () => {
  const practice = await startPractice({
    mode: "live",
    signatureEnforced: true,
    connectionId: APP_A.id,
    fromNumber: NUMBER.phone_number,
    keyTest: { ok: false, status: 503 },
    phoneNumbers: [NUMBER],
    callControlApplications: [APP_A],
    supportContact: "Dana Support",
  });
  try {
    const result = await runCli(["check", "--site", practice.url], {
      CC_OPERATOR_PASSWORD: OPERATOR_PASSWORD,
    });
    assert.equal(result.status, 0, result.all);
    assert.match(
      result.stdout,
      /Phone system: Can't check the phone system right now\. Calls may still work\.\n/,
    );
    assert.match(result.stdout, /Voice API credentials: check failed \(HTTP 503\)/);
    assert.equal(result.stdout.includes("Not working: calls can't come in or go out"), false);
  } finally {
    await practice.close();
  }
});

test("the command has no built-in password file and will not send a password over plain http to a remote host", async () => {
  const source = readFileSync(SCRIPT, "utf8");
  assert.equal(source.includes("private/var/folders"), false);
  assert.equal(source.includes("aie-operator-password.txt"), false);
  assert.equal(source.includes("DEFAULT_OPERATOR_PASSWORD_FILE"), false);

  const noPassword = await runCli(["check", "--site", "https://example.test"], {});
  assert.equal(noPassword.status, 1);
  assert.match(noPassword.stderr, /The shared password is not set/);
  assert.equal(noPassword.all.includes("aie-operator-password.txt"), false);

  const usage = await runCli(["--help"]);
  assert.equal(usage.status, 2);
  assert.match(usage.stderr, /CC_OPERATOR_PASSWORD or SOFTPHONE_PASSWORD_FILE/);
  assert.match(usage.stderr, /transcript-engine \[ID\]/);
  assert.equal(usage.all.includes("aie-operator"), false);
  const install = readFileSync(path.join(ROOT, "docs/INSTALL.md"), "utf8");
  assert.match(install, /## `transcript-engine \[ID\]`/);
  assert.match(install, /node scripts\/phone-system\.mjs transcript-engine omi-health\/omi-med-stt-v1 --site https:\/\/example\.test/);

  for (const site of ["http://example.test", "http://example.test:3100", "http://192.168.1.10"]) {
    const result = await runCli(["check", "--site", site], {
      CC_OPERATOR_PASSWORD: OPERATOR_PASSWORD,
    });
    assert.equal(result.status, 1, site);
    assert.match(result.stderr, /Use https:\/\/ for the site address/);
    assert.match(result.stderr, /localhost, 127\.0\.0\.1 or \[::1\]/);
    assert.equal(result.all.includes(OPERATOR_PASSWORD), false);
  }
});

test("usage errors and bad limits stop before signing in or sending anything", async () => {
  const noCommand = await runCli([]);
  assert.equal(noCommand.status, 2);
  assert.match(noCommand.stderr, /Usage:/);

  const missingSite = await runCli(["check"], {});
  assert.equal(missingSite.status, 1);
  assert.match(missingSite.stderr, /Set the site address/);

  const practice = await startPractice();
  try {
    const badAction = await runCli(["test-run", "pause", "--site", practice.url], {
      CC_OPERATOR_PASSWORD: OPERATOR_PASSWORD,
    });
    assert.equal(badAction.status, 2);
    assert.match(badAction.stderr, /Use test-run start or test-run stop/);
    assert.equal(practice.state.operatorLogins, 0);

    const badLimit = await runCli(
      ["test-run", "start", "--site", practice.url, "--minutes", "0"],
      { CC_OPERATOR_PASSWORD: OPERATOR_PASSWORD },
    );
    assert.equal(badLimit.status, 2);
    assert.match(badLimit.stderr, /Minutes must be a whole number/);
    assert.equal(practice.state.operatorLogins, 0);
    assert.deepEqual(practice.state.testRunPosts, []);
  } finally {
    await practice.close();
  }
});
