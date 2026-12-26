import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SETUP = path.join(HERE, "setup-copy.mjs");
const API_KEY = "KEY0GOLIVETEST0000000000000000";
const COPY_NUMBER = "+12028675303";
const LIVE_LINE = "+12028675300";
const SITE_URL = "https://contact-center-staging.example.com";

function fakeEdge(t) {
  const dir = mkdtempSync(path.join(os.tmpdir(), "golive-setup-edge-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const stateFile = path.join(dir, "state.json");
  const logFile = path.join(dir, "calls.log");
  writeFileSync(stateFile, JSON.stringify({ secrets: {} }));
  const bin = path.join(dir, "telnyx-edge");
  writeFileSync(
    bin,
    `#!/usr/bin/env node
import fs from "node:fs";
const stateFile = ${JSON.stringify(stateFile)};
const logFile = ${JSON.stringify(logFile)};
const state = JSON.parse(fs.readFileSync(stateFile, "utf8"));
const args = process.argv.slice(2);
fs.appendFileSync(logFile, JSON.stringify({ args: args.map((a, i) => (args[0] === "secrets" && args[1] === "add" && i >= 3 ? "<redacted>" : a)) }) + "\\n");
if (args[0] === "secrets" && args[1] === "list") {
  process.stdout.write("SECRET ID                              SECRET NAME          CREATED AT            UPDATED AT\\n");
  process.stdout.write("--------------------------------------  -------------------  --------------------  --------------------\\n");
  let n = 0;
  for (const name of Object.keys(state.secrets)) {
    n += 1;
    process.stdout.write("00000000-0000-0000-0000-00000000000" + n + "  " + name.padEnd(19) + "  2026-01-01T00:00:00Z  2026-01-01T00:00:00Z\\n");
  }
  process.exit(0);
}
if (args[0] === "secrets" && args[1] === "add") {
  state.secrets[args[2]] = args[3] || "";
  fs.writeFileSync(stateFile, JSON.stringify(state));
  process.exit(0);
}
if (args[0] === "secrets" && args[1] === "delete") {
  delete state.secrets[args[2]];
  fs.writeFileSync(stateFile, JSON.stringify(state));
  process.exit(0);
}
process.stderr.write("fake telnyx-edge: unknown command\\n");
process.exit(2);
`,
  );
  chmodSync(bin, 0o755);
  return {
    bin,
    stateFile,
    logFile,
    state: () => JSON.parse(readFileSync(stateFile, "utf8")),
    calls: () => (existsSync(logFile) ? readFileSync(logFile, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l)) : []),
  };
}

async function startFakeTelnyx(t, options = {}) {
  const liveApp = options.noLiveApp
    ? null
    : {
        id: "live-app-9",
        application_name: "Live Voice App",
        webhook_event_url: "https://live.example/api/telnyx/voice/webhook",
        ...(options.liveProfile === null
          ? {}
          : { outbound: { outbound_voice_profile_id: options.liveProfile ?? "profile-live-1" } }),
      };
  const state = {
    apps: options.apps ? [...options.apps] : liveApp ? [liveApp] : [],
    nextAppId: 1000000000000000005,
    phones: [
      { id: "phone-copy", phone_number: COPY_NUMBER, connection_id: options.copyConnection ?? "old-app-1", connection_name: "Old Voice App" },
      { id: "phone-live", phone_number: LIVE_LINE, connection_id: "live-app-9", connection_name: "Live Voice App" },
    ],
  };
  const requests = [];
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    let body = null;
    if (chunks.length) {
      try { body = JSON.parse(Buffer.concat(chunks).toString("utf8")); } catch { body = null; }
    }
    const url = new URL(req.url, "http://127.0.0.1");
    requests.push({ method: req.method, path: url.pathname, query: url.search, body });
    const send = (status, obj) => {
      const text = JSON.stringify(obj);
      res.writeHead(status, { "content-type": "application/json", "content-length": Buffer.byteLength(text) });
      res.end(text);
    };
    if (options.failCreate && req.method === "POST" && url.pathname === "/v2/call_control_applications") {
      return send(500, { errors: [{ title: "Server error", detail: `bad key ${API_KEY}` }] });
    }
    if (req.method === "GET" && url.pathname === "/v2/call_control_applications") {
      return send(200, { data: state.apps });
    }
    if (req.method === "POST" && url.pathname === "/v2/call_control_applications") {
      const app = {
        id: String(state.nextAppId++),
        application_name: body?.application_name ?? "",
        webhook_event_url: body?.webhook_event_url ?? "",
        ...(body?.outbound && typeof body.outbound === "object"
          ? { outbound: { ...body.outbound } }
          : {}),
      };
      state.apps.push(app);
      return send(201, { data: app });
    }
    let m = /^\/v2\/call_control_applications\/([^/]+)$/.exec(url.pathname);
    if (m && req.method === "PATCH") {
      const app = state.apps.find((a) => String(a.id) === decodeURIComponent(m[1]));
      if (!app) return send(404, { errors: [{ title: "Not found" }] });
      if (body?.webhook_event_url !== undefined) app.webhook_event_url = body.webhook_event_url;
      if (body?.application_name !== undefined) app.application_name = body.application_name;
      if (body?.outbound && typeof body.outbound === "object") {
        app.outbound = { ...(app.outbound || {}), ...body.outbound };
      }
      return send(200, { data: app });
    }
    if (m && req.method === "DELETE") {
      const idx = state.apps.findIndex((a) => String(a.id) === decodeURIComponent(m[1]));
      if (idx === -1) return send(404, { errors: [{ title: "Not found" }] });
      const [removed] = state.apps.splice(idx, 1);
      return send(200, { data: removed });
    }
    if (req.method === "GET" && url.pathname === "/v2/phone_numbers") {
      if (options.lookupReturnsLiveOnly) {
        return send(200, { data: state.phones.filter((p) => p.phone_number === LIVE_LINE) });
      }
      return send(200, { data: state.phones });
    }
    m = /^\/v2\/phone_numbers\/([^/]+)$/.exec(url.pathname);
    if (m && req.method === "PATCH") {
      const phone = state.phones.find((p) => p.id === decodeURIComponent(m[1]));
      if (!phone) return send(404, { errors: [{ title: "Not found" }] });
      phone.connection_id = body?.connection_id ?? null;
      return send(200, { data: phone });
    }
    return send(404, { errors: [{ title: "Not found" }] });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  return { url: `http://127.0.0.1:${server.address().port}`, state, requests };
}

function setupEnv(t, { edge, fake, quiet = false } = {}) {
  const dir = mkdtempSync(path.join(os.tmpdir(), "golive-setup-run-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const envFile = path.join(dir, "live.env");
  writeFileSync(envFile, `TELNYX_API_KEY=${API_KEY}\n`);
  const setupDir = path.join(dir, "copy-setup");
  const quietFile = path.join(dir, "QUIET");
  if (quiet) writeFileSync(quietFile, "busy\n");
  return {
    dir,
    setupDir,
    quietFile,
    envFile,
    env: {
      ...process.env,
      COPY_FAKE_URL: fake.url,
      COPY_SETUP_DIR: setupDir,
      COPY_QUIET_FILE: quietFile,
      COPY_VOICE_APP_FILE: path.join(dir, "voice-app.json"),
      COPY_ENV_FILE: envFile,
      TELNYX_EDGE_BIN: edge.bin,
      FAKE_EDGE_STATE: edge.stateFile,
      FAKE_EDGE_LOG: edge.logFile,
      COPY_TEST_TTY: "1",
    },
  };
}

function runSetup(argv, env, input = "") {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [SETUP, ...argv], { env });
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGKILL");
    }, 20000);
    child.stdout.on("data", (c) => { stdout += String(c); });
    child.stderr.on("data", (c) => { stderr += String(c); });
    child.on("close", (status) => {
      clearTimeout(timer);
      resolve({ status: timedOut ? null : status, stdout, stderr });
    });
    if (input) child.stdin.end(input);
    else child.stdin.end();
  });
}

function allFiles(dir) {
  const out = [];
  if (!existsSync(dir)) return out;
  for (const name of readdirSync(dir)) {
    const full = path.join(dir, name);
    if (statSync(full).isDirectory()) out.push(...allFiles(full));
    else out.push(full);
  }
  return out;
}

test("setup creates secrets, login file, voice app and moves only the copy number; repeatable and undoable", async (t) => {
  const edge = fakeEdge(t);
  const fake = await startFakeTelnyx(t);
  const { env, setupDir, quietFile } = setupEnv(t, { edge, fake });
  const voiceFile = env.COPY_VOICE_APP_FILE;

  const checkBefore = await runSetup(["--check"], env);
  assert.equal(checkBefore.status, 1, checkBefore.stderr);
  assert.match(checkBefore.stdout, /CENTER_SECRET: missing/);
  assert.match(checkBefore.stdout, /COPY_SETUP_PASSWORD: missing/);
  assert.equal(edge.state().secrets.CENTER_SECRET, undefined);
  assert.equal(fake.requests.length > 0, true);
  const readsBefore = fake.requests.length;

  const first = await runSetup([], env, "yes\n");
  assert.equal(first.status, 0, `${first.stdout}\n${first.stderr}`);
  assert.equal(first.stdout.includes(API_KEY), false, "API key must never be printed");
  assert.equal(first.stderr.includes(API_KEY), false);
  const state = edge.state();
  for (const name of ["CENTER_SECRET", "CC_SESSION_SECRET", "COPY_SETUP_PASSWORD"]) {
    assert.ok(state.secrets[name] && state.secrets[name].length >= 40, `${name} created`);
  }
  const loginFile = path.join(setupDir, "test-login.json");
  assert.equal(existsSync(loginFile), true);
  assert.equal(statSync(loginFile).mode & 0o777, 0o600);
  const login = JSON.parse(readFileSync(loginFile, "utf8"));
  assert.equal(login.password, state.secrets.COPY_SETUP_PASSWORD);
  assert.equal(login.site, SITE_URL);
  assert.equal(first.stdout.includes(login.password), false, "created password must not be printed");
  assert.equal(first.stderr.includes(login.password), false);

  const app = fake.state.apps.find((a) => a.application_name === "contact-center-test");
  assert.ok(app, "copy app created");
  assert.equal(fake.state.apps.length, 2, "live app plus copy app");
  assert.equal(app.application_name, "contact-center-test");
  assert.equal(app.webhook_event_url, `${SITE_URL}/api/telnyx/voice/webhook`);
  assert.equal(
    app.outbound?.outbound_voice_profile_id,
    "profile-live-1",
    "copy voice app gets the live app's outbound voice profile",
  );
  const liveApp = fake.state.apps.find((a) => a.id === "live-app-9");
  assert.equal(liveApp.outbound?.outbound_voice_profile_id, "profile-live-1");
  assert.equal(
    fake.requests.some((r) => r.method !== "GET" && r.path.includes("live-app-9")),
    false,
    "live voice app is never written",
  );
  const savedApp = JSON.parse(readFileSync(voiceFile, "utf8"));
  assert.equal(savedApp.id, app.id);
  assert.equal(savedApp.name, "contact-center-test");

  const before = JSON.parse(readFileSync(path.join(setupDir, "number-before.json"), "utf8"));
  assert.equal(before.phone_number, COPY_NUMBER);
  assert.equal(before.phone_number_id, "phone-copy");
  assert.equal(before.connection_id, "old-app-1");
  const copyPhone = fake.state.phones.find((p) => p.id === "phone-copy");
  const livePhone = fake.state.phones.find((p) => p.id === "phone-live");
  assert.equal(copyPhone.connection_id, app.id);
  assert.equal(livePhone.connection_id, "live-app-9", "live line is never touched");
  assert.equal(
    fake.requests.some((r) => r.path === "/v2/phone_numbers/phone-live"),
    false,
    "no request ever targets the live line",
  );
  assert.deepEqual(
    fake.requests
      .filter((r) => r.method !== "GET" && r.path.startsWith("/v2/call_control_applications"))
      .map((r) => `${r.method} ${r.path}`),
    ["POST /v2/call_control_applications"],
    "only the new copy voice application was written",
  );
  assert.deepEqual(
    fake.requests
      .filter((r) => r.method !== "GET" && r.path.startsWith("/v2/phone_numbers"))
      .map((r) => `${r.method} ${r.path}`),
    ["PATCH /v2/phone_numbers/phone-copy"],
    "only the copy number was moved",
  );
  for (const file of allFiles(setupDir)) {
    if (file === loginFile) continue;
    assert.equal(readFileSync(file, "utf8").includes(login.password), false, `${file} must not hold the password`);
    assert.equal(readFileSync(file, "utf8").includes(API_KEY), false, `${file} must not hold the API key`);
  }
  assert.equal(existsSync(quietFile), false, "setup does not create the quiet flag file");

  const requestsAfterFirst = fake.requests.length;
  const callsAfterFirst = edge.calls().length;
  const beforeText = readFileSync(path.join(setupDir, "number-before.json"), "utf8");
  const second = await runSetup([], env, "yes\n");
  assert.equal(second.status, 0, `${second.stdout}\n${second.stderr}`);
  assert.match(second.stdout, /CENTER_SECRET: already in place/);
  assert.match(second.stdout, /COPY_SETUP_PASSWORD: already in place/);
  assert.match(second.stdout, /contact-center-test.*already present/);
  assert.ok(second.stdout.includes(`${COPY_NUMBER}: already attached`));
  assert.equal(fake.state.apps.length, 2, "repeatable: no duplicate voice app");
  assert.equal(readFileSync(path.join(setupDir, "number-before.json"), "utf8"), beforeText, "number-before is never rewritten");
  assert.equal(edge.state().secrets.CENTER_SECRET, state.secrets.CENTER_SECRET);
  assert.equal(edge.state().secrets.COPY_SETUP_PASSWORD, state.secrets.COPY_SETUP_PASSWORD);
  const addedSecretCalls = edge.calls().slice(callsAfterFirst).filter((c) => c.args[1] === "add");
  assert.equal(addedSecretCalls.length, 0, "no secrets added twice");
  assert.ok(fake.requests.length > requestsAfterFirst, "repeat run checked state over the API");

  const checkAfter = await runSetup(["--check"], env);
  assert.equal(checkAfter.status, 0, `${checkAfter.stdout}\n${checkAfter.stderr}`);
  assert.match(checkAfter.stdout, /Copy setup check passed/);
  assert.equal(checkAfter.stdout.includes(API_KEY), false);
  const postsBeforeCheck = fake.requests.filter((r) => r.method !== "GET").length;
  assert.equal(postsBeforeCheck, 2, "check made no writes (create app + attach number only)");

  const undo = await runSetup(["--undo"], env, "yes\n");
  assert.equal(undo.status, 0, `${undo.stdout}\n${undo.stderr}`);
  assert.match(undo.stdout, /put back to old-app-1/);
  assert.equal(copyPhone.connection_id, "old-app-1", "number restored");
  assert.equal(livePhone.connection_id, "live-app-9");
  assert.equal(fake.state.apps.length, 1, "copy voice app removed, live app kept");
  const afterUndo = edge.state().secrets;
  assert.equal(afterUndo.COPY_SETUP_PASSWORD, undefined);
  assert.equal(afterUndo.CENTER_SECRET, state.secrets.CENTER_SECRET, "base secrets left alone");
  assert.equal(afterUndo.CC_SESSION_SECRET, state.secrets.CC_SESSION_SECRET);
  assert.equal(existsSync(voiceFile), false);
  assert.equal(existsSync(loginFile), false);
});

test("setup waits while QUIET exists, then goes on by itself after the wait", async (t) => {
  const edge = fakeEdge(t);
  const fake = await startFakeTelnyx(t);
  const { env, quietFile } = setupEnv(t, { edge, fake, quiet: true });
  env.COPY_QUIET_WAIT_MS = "120";
  env.COPY_QUIET_POLL_MS = "20";
  const started = Date.now();
  const res = await runSetup([], env, "yes\n");
  const elapsed = Date.now() - started;
  assert.equal(res.status, 0, `${res.stdout}\n${res.stderr}`);
  assert.match(res.stdout, /The live site is being tested, waiting/);
  assert.ok(elapsed >= 100, `waited before going on (${elapsed}ms)`);
  assert.equal(existsSync(quietFile), true, "QUIET file is not touched");
  assert.equal(fake.state.apps.some((a) => a.application_name === "contact-center-test"), true);
  assert.equal(res.stdout.trimEnd().split("\n").at(-1), "Done. You can close this window.");
});

test("setup waits until QUIET is gone, then continues without waiting the full time", async (t) => {
  const edge = fakeEdge(t);
  const fake = await startFakeTelnyx(t);
  const { env, quietFile } = setupEnv(t, { edge, fake, quiet: true });
  env.COPY_QUIET_WAIT_MS = "8000";
  env.COPY_QUIET_POLL_MS = "20";
  const started = Date.now();
  const pending = runSetup(["--check"], env);
  setTimeout(() => rmSync(quietFile, { force: true }), 120);
  const res = await pending;
  const elapsed = Date.now() - started;
  assert.equal(res.status, 1, "check still reports missing items");
  assert.match(res.stdout, /The live site is being tested, waiting/);
  assert.ok(elapsed < 4000, `went on soon after QUIET disappeared (${elapsed}ms)`);
  assert.equal(res.stdout.trimEnd().split("\n").at(-1), "Done. You can close this window.");
});

test("the quiet wait default is 12 minutes and other refusals stay", async (t) => {
  const source = readFileSync(SETUP, "utf8");
  assert.match(source, /DEFAULT_QUIET_WAIT_MS = 12 \* 60 \* 1000/);
  const edge = fakeEdge(t);
  const fake = await startFakeTelnyx(t);
  const { env } = setupEnv(t, { edge, fake, quiet: true });
  const nonTty = { ...env, COPY_TEST_TTY: "" };
  const res = await new Promise((resolve) => {
    const child = spawn(process.execPath, [SETUP], { env: nonTty });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (c) => { stdout += String(c); });
    child.stderr.on("data", (c) => { stderr += String(c); });
    child.stdin.end();
    child.on("close", (status) => resolve({ status, stdout, stderr }));
  });
  assert.equal(res.status, 1);
  assert.match(res.stderr, /stdin is not a TTY/);
  assert.equal(fake.requests.length, 0);
});

test("an existing copy voice app without an outbound voice profile gets the live one; live app is never written", async (t) => {
  const edge = fakeEdge(t);
  const fake = await startFakeTelnyx(t, {
    apps: [
      {
        id: "live-app-9",
        application_name: "Live Voice App",
        webhook_event_url: "https://live.example/api/telnyx/voice/webhook",
        outbound: { outbound_voice_profile_id: "profile-live-1" },
      },
      {
        id: "copy-app-7",
        application_name: "contact-center-test",
        webhook_event_url: `${SITE_URL}/api/telnyx/voice/webhook`,
      },
    ],
  });
  const { env } = setupEnv(t, { edge, fake });
  const res = await runSetup([], env, "yes\n");
  assert.equal(res.status, 0, `${res.stdout}\n${res.stderr}`);
  const copyApp = fake.state.apps.find((a) => a.id === "copy-app-7");
  assert.equal(copyApp.outbound?.outbound_voice_profile_id, "profile-live-1");
  const liveApp = fake.state.apps.find((a) => a.id === "live-app-9");
  assert.equal(liveApp.outbound?.outbound_voice_profile_id, "profile-live-1");
  assert.equal(
    fake.requests.some((r) => r.method !== "GET" && r.path.includes("live-app-9")),
    false,
    "live voice app is never written",
  );
  assert.equal(res.stdout.trimEnd().split("\n").at(-1), "Done. You can close this window.");
});

test("when the live voice app has no outbound voice profile, setup says so and goes on", async (t) => {
  const edge = fakeEdge(t);
  const fake = await startFakeTelnyx(t, { liveProfile: null });
  const { env } = setupEnv(t, { edge, fake });
  const res = await runSetup([], env, "yes\n");
  assert.equal(res.status, 0, `${res.stdout}\n${res.stderr}`);
  assert.match(res.stdout, /has no outbound voice profile/i);
  const copyApp = fake.state.apps.find((a) => a.application_name === "contact-center-test");
  assert.ok(copyApp, "copy app created");
  assert.equal(copyApp.outbound?.outbound_voice_profile_id, undefined);
  assert.equal(res.stdout.trimEnd().split("\n").at(-1), "Done. You can close this window.");
});

test("setup stops at the first problem, refuses another or the live number, and never prints the key", async (t) => {
  {
    const edge = fakeEdge(t);
    const fake = await startFakeTelnyx(t, { failCreate: true });
    const { env } = setupEnv(t, { edge, fake });
    const res = await runSetup([], env, "yes\n");
    assert.equal(res.status, 1);
    assert.match(res.stderr, /call_control_applications failed/);
    assert.equal(res.stderr.includes(API_KEY), false, "API key scrubbed from error text");
    assert.equal(res.stdout.includes(API_KEY), false);
    const phone = fake.state.phones.find((p) => p.id === "phone-copy");
    assert.equal(phone.connection_id, "old-app-1", "number not moved when voice app creation fails");
    assert.equal(existsSync(env.COPY_VOICE_APP_FILE), false);
  }
  {
    const edge = fakeEdge(t);
    const fake = await startFakeTelnyx(t, { lookupReturnsLiveOnly: true });
    const { env } = setupEnv(t, { edge, fake });
    const res = await runSetup([], env, "yes\n");
    assert.equal(res.status, 1);
    assert.match(res.stderr, /\+12028675303 was not found/);
    assert.equal(fake.state.phones.find((p) => p.id === "phone-copy").connection_id, "old-app-1");
    assert.equal(fake.state.phones.find((p) => p.id === "phone-live").connection_id, "live-app-9");
  }
  {
    const edge = fakeEdge(t);
    const fake = await startFakeTelnyx(t);
    const { env } = setupEnv(t, { edge, fake });
    const help = await runSetup(["--help"], env);
    assert.equal(help.status, 0);
    assert.match(help.stdout, /Usage: node golive\/setup-copy\.mjs/);
    assert.equal(fake.requests.length, 0);
    assert.equal(edge.calls().length, 0);
    const unknown = await runSetup(["--ship"], env);
    assert.equal(unknown.status, 1);
    assert.match(unknown.stderr, /unknown arguments/);
    assert.equal(fake.requests.length, 0);
  }
});

test("setup source names the copy number and refuses the live line", () => {
  const source = readFileSync(SETUP, "utf8");
  assert.match(source, /export const NUMBER = "\+12028675303"/);
  assert.match(source, /export const LIVE_LINE = "\+12028675300"/);
  assert.match(source, /if \(digits\(NUMBER\) === digits\(LIVE_LINE\)\)/);
});
