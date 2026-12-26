// One-command local rehearsal for the version 1 softphone tests.
// Boots the stand-in relay, fake Telnyx and the local fixture app (or a real
// app with --app-dir and --app-port), then runs each version 1 test script in
// its own process and prints PASS/FAIL per test.
// Usage: node run-all.cjs --app-dir=<dir> --app-port=<port> --relay=real|standin
//   --relay-script=<proof-host.mjs> --skip-build --only=<test-id,...>
"use strict";
const fs = require("node:fs");
const net = require("node:net");
const os = require("node:os");
const path = require("node:path");
const crypto = require("node:crypto");
const { spawn, spawnSync } = require("node:child_process");
const config = require("../config.cjs");
const copyRules = require("../copy.cjs");
const voices = require("../voices.cjs");
const checks = require("../checks.cjs");

const ROOT = path.join(__dirname, "..");
const args = config.parseArgs();

const HOST = "127.0.0.1";
const PORT_MIN = 3160;
const PORT_MAX = 3190;
const DEFAULT_NO_ANSWER_MS = 3500;

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function portFree(port) {
  return new Promise((resolve) => {
    const srv = net.createServer();
    srv.once("error", () => resolve(false));
    srv.listen(port, HOST, () => srv.close(() => resolve(true)));
  });
}

async function pickPort(used) {
  for (let p = PORT_MIN; p <= PORT_MAX; p += 1) {
    if (used.has(p)) continue;
    // eslint-disable-next-line no-await-in-loop
    if (await portFree(p)) {
      used.add(p);
      return p;
    }
  }
  throw new Error(`no free port in ${PORT_MIN}-${PORT_MAX}`);
}

async function waitHealth(url, { timeoutMs = 25000, child = null } = {}) {
  const started = Date.now();
  let last = "";
  while (Date.now() - started < timeoutMs) {
    if (child && child.exitCode !== null) throw new Error(`service exited early (${child.exitCode}): ${url}`);
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(2000), cache: "no-store" });
      if (res.ok) return true;
      last = "status " + res.status;
    } catch (error) {
      last = String(error.message || error).slice(0, 80);
    }
    await sleep(200);
  }
  throw new Error(`service did not become healthy: ${url} (${last})`);
}

function startChild(name, script, env, cwd = ROOT) {
  const child = spawn(process.execPath, [script], {
    cwd,
    env: { ...process.env, ...env },
    stdio: ["ignore", "pipe", "pipe"],
  });
  const logs = [];
  const capture = (chunk) => {
    const text = chunk.toString("utf8");
    logs.push(text);
    if (logs.length > 200) logs.shift();
  };
  child.stdout.on("data", capture);
  child.stderr.on("data", capture);
  child.logs = logs;
  child.label = name;
  return child;
}

async function stopChild(child) {
  if (!child || child.exitCode !== null) return;
  try {
    child.kill("SIGTERM");
  } catch {}
  const started = Date.now();
  while (child.exitCode === null && Date.now() - started < 2500) await sleep(80);
  if (child.exitCode === null) {
    try {
      child.kill("SIGKILL");
    } catch {}
  }
}

async function resetServices({ fakeUrl, relayUrl, appUrl }) {
  for (const base of [fakeUrl, relayUrl, appUrl]) {
    if (!base) continue;
    try {
      await fetch(base + "/local/reset", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "{}",
        signal: AbortSignal.timeout(5000),
      });
    } catch {}
  }
}

// Build the production standalone app once. Rehearsals then boot the built
// server (never next dev) and restart it fresh for each test.
function runBuild(appDir) {
  console.log("Building production standalone app (npm run build) ...");
  const env = { ...process.env };
  delete env.TELNYX_API_KEY;
  delete env.TELNYX_PUBLIC_KEY;
  const res = spawnSync("npm", ["run", "build"], {
    cwd: appDir,
    env,
    encoding: "utf8",
    timeout: 300000,
  });
  if (res.status !== 0) {
    const tail = ((res.stdout || "") + "\n" + (res.stderr || "")).trim().split("\n").slice(-40).join("\n");
    throw new Error(`npm run build failed (status ${res.status}):\n${tail}`);
  }
  if (!fs.existsSync(path.join(appDir, "build", "standalone", "server.js"))) {
    throw new Error("npm run build finished but build/standalone/server.js is missing");
  }
  console.log("Production build ready.");
}

// Same switches and rules as golive/copy/prepare.mjs: off unless exactly
// COPY_TRANSFERS=1 or COPY_BUSY_LINES=1; anything else is refused.
function copySwitchValues(env = process.env) {
  const read = (name) => {
    const raw = env[name];
    if (raw === undefined) return "0";
    if (raw !== "0" && raw !== "1") {
      throw new Error(`Refused: ${name} must be 0 or 1 (got ${JSON.stringify(raw)}).`);
    }
    return raw;
  };
  return { transfers: read("COPY_TRANSFERS"), busyLines: read("COPY_BUSY_LINES") };
}

function realAppEnv({
  fakeUrl,
  relayUrl,
  secret,
  telnyxPublicKey,
  noAnswerMs,
  appPort,
  password,
  copyMode = false,
  copySetupPassword = "",
  copyDbPath = ":memory:",
  copySwitches = { transfers: "0", busyLines: "0" },
}) {
  const base = {
    TELNYX_API_BASE_URL: fakeUrl + "/v2",
    // Local live mode against the fake Telnyx only (never a real key).
    TELNYX_API_KEY: process.env.SOFTPHONE_TEST_API_KEY || "test-key-local",
    TELNYX_PUBLIC_KEY: telnyxPublicKey,
    TELNYX_CONNECTION_ID: "00000000-0000-0000-0000-000000000001",
    TELNYX_FROM_NUMBER: "+12028675300",
    SOFTPHONE_RELAY_URL: relayUrl,
    SOFTPHONE_RELAY_SECRET: secret,
    CC_LOCAL_DB_PATH: ":memory:",
    SOFTPHONE_NO_ANSWER_MS: noAnswerMs,
    CC_OPERATOR_PASSWORD: password,
    NODE_ENV: "production",
    PORT: String(appPort),
    HOST,
  };
  if (!copyMode) return base;
  return {
    ...base,
    // Same environment the contact-center-test copy deploys with, pointed at
    // loopback fake services. Never a live address or number.
    TELNYX_FROM_NUMBER: copyRules.COPY_SERVICE_TO,
    CC_LOCAL_DB_PATH: copyDbPath,
    COPY_OF_LIVE: "1",
    COPY_ALLOWED_NUMBERS: copyRules.COPY_ALLOWED_NUMBERS.join(","),
    COPY_MAX_CALLS: "30",
    COPY_MAX_DOLLARS: "12",
    COPY_MAX_CONCURRENT: "4",
    COPY_MAX_CALL_MINUTES: "5",
    COPY_VERSION: "1",
    CENTER_RELAY_URL: relayUrl,
    CENTER_URL: relayUrl,
    APP_PUBLIC_URL: `http://${HOST}:${appPort}`,
    CC_PERSON_LOGIN: "1",
    CC_SESSION_SECRET: crypto.randomBytes(32).toString("base64url"),
    CC_TRANSFERS: copySwitches.transfers,
    CC_BUSY_LINES: copySwitches.busyLines,
    CC_CALLBACKS: "0",
    COPY_SETUP_PASSWORD: copySetupPassword,
  };
}

function writePrivate(file, content, mode = 0o600) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  fs.writeFileSync(file, content, { mode });
  try {
    fs.chmodSync(file, mode);
  } catch {}
}

function copyRehearsalEnv({ copyRoot, appUrl, relayUrl, fakeUrl, secretFile, secret, peopleFile = "" }) {
  return {
    COPY_TEST: "1",
    SOFTPHONE_COPY: "1",
    SOFTPHONE_LOCAL: "1",
    SOFTPHONE_COPY_ROOT: copyRoot,
    SOFTPHONE_APP_URL: appUrl,
    SOFTPHONE_RELAY_URL: relayUrl,
    SOFTPHONE_FAKE_TELNYX_URL: fakeUrl,
    SOFTPHONE_TELNYX_API_BASE: fakeUrl + "/v2",
    TELNYX_API_KEY: "test-key-local",
    SOFTPHONE_COPY_APP_ID: "app_cc",
    SOFTPHONE_CALLER_ASSISTANT_ID: "assistant_local_copy",
    SOFTPHONE_COPY_CALLER_ASSISTANT_ID: "assistant_local_copy",
    SOFTPHONE_COPY_RELAY_SECRET_FILE: secretFile,
    SOFTPHONE_RELAY_SECRET_FILE: secretFile,
    SOFTPHONE_RELAY_SECRET: secret,
    SOFTPHONE_GATE: path.join(copyRoot, "calls", "gate.json"),
    SOFTPHONE_COPY_LEDGER: path.join(copyRoot, "calls", "ledger.json"),
    SOFTPHONE_COPY_EVIDENCE: path.join(copyRoot, "calls", "evidence"),
    SOFTPHONE_COPY_TEST_LOGIN: path.join(copyRoot, "test-login.json"),
    SOFTPHONE_COPY_QUIET: path.join(copyRoot, "QUIET"),
    SOFTPHONE_COPY_QUIET_OVER: path.join(copyRoot, "quiet-over"),
    ...(peopleFile ? { SOFTPHONE_COPY_PEOPLE: peopleFile } : {}),
  };
}

function runCopyPeople({ appUrl, env, peopleFile, testLoginFile }) {
  const res = spawnSync(
    process.execPath,
    [path.join(ROOT, "live", "copy-people.cjs"), "--app-url=" + appUrl],
    {
      cwd: ROOT,
      env: { ...process.env, ...env, SOFTPHONE_LOCAL: "1", SOFTPHONE_COPY_PEOPLE: peopleFile, SOFTPHONE_COPY_TEST_LOGIN: testLoginFile },
      encoding: "utf8",
      timeout: 60000,
    },
  );
  if (res.status !== 0) {
    const tail = ((res.stdout || "") + "\n" + (res.stderr || "")).trim().split("\n").slice(-8).join("\n");
    throw new Error(`copy-people setup failed (status ${res.status}):\n${tail}`);
  }
  return res.stdout;
}

function spawnRealApp(appDir, env) {
  const app = spawn(process.execPath, ["server.mjs"], {
    cwd: appDir,
    env: { ...process.env, ...env },
    stdio: ["ignore", "pipe", "pipe"],
  });
  app.logs = [];
  app.label = "real-app";
  app.stdout.on("data", (c) => app.logs.push(c.toString("utf8")));
  app.stderr.on("data", (c) => app.logs.push(c.toString("utf8")));
  return app;
}

async function prepareRealApp(appUrl, child, password) {
  await waitHealth(appUrl + "/health", { child, timeoutMs: 30000 });
  // Real app in live mode only dials approved test numbers while a test
  // run is open (same gate the live runner opens). Local fake only.
  const loginRes = await fetch(appUrl + "/__login", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: "password=" + encodeURIComponent(password),
    redirect: "manual",
  });
  const setCookies =
    typeof loginRes.headers.getSetCookie === "function"
      ? loginRes.headers.getSetCookie()
      : [loginRes.headers.get("set-cookie") || ""];
  const cookie = setCookies
    .map((c) => String(c || "").split(";")[0])
    .filter(Boolean)
    .join("; ");
  if (loginRes.status >= 400 || !cookie) throw new Error("local operator login failed: status " + loginRes.status);
  const runRes = await fetch(appUrl + "/api/test-run", {
    method: "POST",
    headers: { cookie, "content-type": "application/json" },
    body: JSON.stringify({ action: "start", minutes: 120, maxCalls: 30 }),
  });
  if (!runRes.ok) {
    throw new Error("local test run start failed: status " + runRes.status + " " + (await runRes.text()).slice(0, 200));
  }
}

function runTestProcess(testDef, env, { timeoutMs }) {
  return new Promise((resolve) => {
    const script = path.join(ROOT, "tests", testDef.file);
    const started = Date.now();
    const child = spawn(process.execPath, [script], {
      cwd: ROOT,
      env: { ...process.env, ...env, SOFTPHONE_LOCAL: "1", SOFTPHONE_RESULT: "1" },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let out = "";
    let err = "";
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      try {
        child.kill("SIGKILL");
      } catch {}
    }, timeoutMs);
    child.stdout.on("data", (c) => {
      out += c.toString("utf8");
    });
    child.stderr.on("data", (c) => {
      err += c.toString("utf8");
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      let result = null;
      for (const line of out.split("\n")) {
        if (line.startsWith("SOFTPHONE_RESULT ")) {
          try {
            result = JSON.parse(line.slice("SOFTPHONE_RESULT ".length));
          } catch {}
        }
      }
      resolve({
        testDef,
        code,
        result,
        out: out
          .split("\n")
          .filter((l) => l && !l.startsWith("SOFTPHONE_RESULT "))
          .join("\n"),
        err: err.trim(),
        timedOut,
        durationMs: Date.now() - started,
      });
    });
  });
}

async function main() {
  // Local rehearsals include version 2 tests when a real app is booted; the
  // live runner calls enabledTests() with defaults and still sees only the 4
  // version 1 tests.
  const version = Number(args.version || 2);
  const copyMode = config.COPY || args.copy === true;
  const copySwitches = copyMode ? copySwitchValues(process.env) : { transfers: "0", busyLines: "0" };
  const all = copyMode
    ? config.COPY_TESTS.filter((t) => t.enabled && (!t.requiresRealApp || Boolean(args["app-dir"])))
    : config.enabledTests(version, { local: true, realApp: Boolean(args["app-dir"]) });
  const only = typeof args.only === "string" ? new Set(args.only.split(",").map((s) => s.trim()).filter(Boolean)) : null;
  const tests = only ? all.filter((t) => only.has(t.id)) : all;
  if (!tests.length) {
    console.error("No matching tests. Enabled: " + all.map((t) => t.id).join(", "));
    process.exit(1);
  }
  if (args.list) {
    for (const t of tests) console.log(`${t.id}\t${t.title}`);
    process.exit(0);
  }

  const missing = checks.missingTools();
  if (missing.length) {
    console.error("Missing tools: " + missing.join("; "));
    process.exit(1);
  }
  for (const name of ["caller_a", "caller_b", "staff_maya", "staff_luis", "staff_priya"]) {
    voices.ensureVoice(name);
  }

  const used = new Set();
  const relayPort = await pickPort(used);
  const fakePort = await pickPort(used);
  const appPort = args["app-port"] ? Number(args["app-port"]) : await pickPort(used);
  if (!Number.isFinite(appPort) || appPort <= 0) throw new Error("--app-port must be a number");
  if (appPort >= 3000 && appPort <= 3027) throw new Error("refusing to use reserved app port " + appPort);

  const relayUrl = `http://${HOST}:${relayPort}`;
  const fakeUrl = `http://${HOST}:${fakePort}`;
  const appUrl = `http://${HOST}:${appPort}`;
  const secret = crypto.randomBytes(32).toString("hex");
  // Local-only Ed25519 keypair so fake Telnyx webhooks pass live-mode
  // signature enforcement. Never used against real Telnyx.
  const telnyxKeys = crypto.generateKeyPairSync("ed25519");
  const telnyxPublicDer = telnyxKeys.publicKey.export({ type: "spki", format: "der" });
  const telnyxPublicKey = telnyxPublicDer.subarray(telnyxPublicDer.length - 32).toString("base64");
  const telnyxPrivateKey = telnyxKeys.privateKey.export({ type: "pkcs8", format: "der" }).toString("base64");
  const noAnswerMs = String(
    args["no-answer-ms"] || process.env.SOFTPHONE_NO_ANSWER_MS || (copyMode ? 25000 : DEFAULT_NO_ANSWER_MS),
  );
  const holdDelayMs = String(args["hold-delay-ms"] || process.env.SOFTPHONE_HOLD_DELAY_MS || "0");
  const copyRoot = copyMode ? fs.mkdtempSync(path.join(os.tmpdir(), "softphone-copy-rehearsal-")) : null;
  const copySetupPassword = copyMode ? "Cc-setup-" + crypto.randomBytes(18).toString("base64url") : "";
  let copySecretFile = null;
  if (copyMode) {
    writePrivate(path.join(copyRoot, "test-login.json"), JSON.stringify({ setup_password: copySetupPassword }) + "\n");
    writePrivate(
      path.join(copyRoot, "calls", "gate.json"),
      JSON.stringify(
        {
          open: true,
          approvedNumbers: [...copyRules.COPY_ALLOWED_NUMBERS],
          expiry: new Date(Date.now() + 2 * 60 * 60 * 1000).toISOString(),
        },
        null,
        2,
      ) + "\n",
    );
    copySecretFile = path.join(copyRoot, "relay-secret");
    writePrivate(copySecretFile, secret + "\n");
  }

  const children = [];
  let exitCode = 0;
  const cleanup = async () => {
    for (const c of children.reverse()) await stopChild(c);
  };
  process.on("SIGINT", async () => {
    await cleanup();
    process.exit(130);
  });
  process.on("SIGTERM", async () => {
    await cleanup();
    process.exit(143);
  });

  try {
    const useRealApp = Boolean(args["app-dir"]);
    const useRealRelay = args.relay === "real";
    let appDir = null;
    if (useRealApp) {
      appDir = path.resolve(String(args["app-dir"]));
      if (!fs.existsSync(path.join(appDir, "package.json"))) throw new Error("--app-dir has no package.json");
      if (args["skip-build"] === true) {
        if (!fs.existsSync(path.join(appDir, "build", "standalone", "server.js"))) {
          throw new Error("--skip-build needs an existing build/standalone/server.js");
        }
      } else {
        runBuild(appDir);
      }
    }

    const relayScript = typeof args["relay-script"] === "string"
      ? path.resolve(String(args["relay-script"]))
      : path.join(ROOT, "..", "softphone-proof", "relay.mjs");
    if (!fs.existsSync(relayScript)) throw new Error("--relay-script does not exist: " + relayScript);
    const relay = useRealRelay
      ? startChild("real-relay", relayScript, {
          SOFTPHONE_PORT: String(relayPort),
          SOFTPHONE_RELAY_SECRET: secret,
          SOFTPHONE_APP_URL: appUrl,
          TELNYX_PUBLIC_KEY: telnyxPublicKey,
          SOFTPHONE_LOCAL_ADAPTER: "1",
        })
      : startChild("standin-relay", path.join(__dirname, "standin-relay.cjs"), {
          SOFTPHONE_RELAY_HOST: HOST,
          SOFTPHONE_RELAY_PORT: String(relayPort),
          SOFTPHONE_RELAY_SECRET: secret,
          SOFTPHONE_APP_URL: appUrl,
          SOFTPHONE_RELAY_QUIET: "1",
          SOFTPHONE_HOLD_DELAY_MS: holdDelayMs,
        });
    children.push(relay);
    const fake = startChild("fake-telnyx", path.join(__dirname, "fake-telnyx.cjs"), {
      SOFTPHONE_FAKE_TELNYX_HOST: HOST,
      SOFTPHONE_FAKE_TELNYX_PORT: String(fakePort),
      SOFTPHONE_APP_URL: appUrl,
      SOFTPHONE_WEBHOOK_PATH: "/api/telnyx/voice/webhook",
      SOFTPHONE_FAKE_SIGNING_KEY: telnyxPrivateKey,
    });
    children.push(fake);

    if (!useRealApp) {
      const app = startChild("fixture-app", path.join(__dirname, "fake-app.cjs"), {
        SOFTPHONE_APP_HOST: HOST,
        SOFTPHONE_APP_PORT: String(appPort),
        SOFTPHONE_RELAY_URL: relayUrl,
        SOFTPHONE_RELAY_SECRET: secret,
        SOFTPHONE_FAKE_TELNYX_URL: fakeUrl,
        SOFTPHONE_NO_ANSWER_MS: noAnswerMs,
        ...(copyMode ? { COPY_SETUP_PASSWORD: copySetupPassword, COPY_TEST: "1" } : {}),
      });
      children.push(app);
    }

    await Promise.all([
      waitHealth(relayUrl + "/health", { child: relay, timeoutMs: 8000 }),
      waitHealth(fakeUrl + "/local/health", { child: fake, timeoutMs: 8000 }),
      ...(useRealApp ? [] : [waitHealth(appUrl + "/health", { child: children[2], timeoutMs: 30000 })]),
    ]);

    const env = {
      SOFTPHONE_APP_URL: appUrl,
      SOFTPHONE_RELAY_URL: relayUrl,
      SOFTPHONE_FAKE_TELNYX_URL: fakeUrl,
      SOFTPHONE_RELAY_SECRET: secret,
      SOFTPHONE_LOCAL_PASSWORD: process.env.SOFTPHONE_LOCAL_PASSWORD || "local-test-password",
      SOFTPHONE_OPERATOR_PASSWORD: process.env.SOFTPHONE_TEST_OPERATOR_PASSWORD || "local-test-password",
      SOFTPHONE_NO_ANSWER_MS: noAnswerMs,
      SOFTPHONE_HOLD_DELAY_MS: holdDelayMs,
      SOFTPHONE_LOCAL_HARNESS_TEST_RUN: args["app-dir"] ? "1" : "0",
      ...(copyMode
        ? copyRehearsalEnv({ copyRoot, appUrl, relayUrl, fakeUrl, secretFile: copySecretFile, secret })
        : {}),
    };
    let fixtureCopyPeople = "";
    if (copyMode && !useRealApp) {
      // One-time first admin + staff logins on the fixture app (people survive
      // /local/reset, unlike the real app which gets a fresh database per test).
      fixtureCopyPeople = path.join(copyRoot, "calls", "people.json");
      runCopyPeople({
        appUrl,
        env,
        peopleFile: fixtureCopyPeople,
        testLoginFile: path.join(copyRoot, "test-login.json"),
      });
      env.SOFTPHONE_COPY_PEOPLE = fixtureCopyPeople;
    }
    console.log(
      `${copyMode ? "Copy rehearsal" : "Local"} softphone tests (version ${version}): ${tests.length} test(s). App ${args["app-dir"] ? "from " + args["app-dir"] : "fixture"}; ports relay=${relayPort} fake=${fakePort} app=${appPort}.` +
        (copyMode ? ` Copy state: ${copyRoot}` : ""),
    );

    const summary = [];
    const password = process.env.SOFTPHONE_TEST_OPERATOR_PASSWORD || "local-test-password";
    for (const testDef of tests) {
      let currentApp = null;
      let testEnv = env;
      if (useRealApp) {
        await resetServices({ fakeUrl, relayUrl, appUrl: null });
        if (copyMode) {
          // The real app gets a fresh SQLite file and fresh staff logins for
          // each test so each starts from the same clean copy state.
          const testDir = path.join(copyRoot, "calls", "rehearsal-" + testDef.id + "-" + Date.now());
          fs.mkdirSync(testDir, { recursive: true, mode: 0o700 });
          const peopleFile = path.join(testDir, "people.json");
          currentApp = spawnRealApp(
            appDir,
            realAppEnv({
              fakeUrl,
              relayUrl,
              secret,
              telnyxPublicKey,
              noAnswerMs,
              appPort,
              password,
              copyMode: true,
              copySetupPassword,
              copyDbPath: path.join(testDir, "app.sqlite"),
              copySwitches,
            }),
          );
          children.push(currentApp);
          await waitHealth(appUrl + "/health", { child: currentApp, timeoutMs: 30000 });
          runCopyPeople({
            appUrl,
            env,
            peopleFile,
            testLoginFile: path.join(copyRoot, "test-login.json"),
          });
          testEnv = { ...env, SOFTPHONE_COPY_PEOPLE: peopleFile };
        } else {
          currentApp = spawnRealApp(
            appDir,
            realAppEnv({ fakeUrl, relayUrl, secret, telnyxPublicKey, noAnswerMs, appPort, password }),
          );
          children.push(currentApp);
          await prepareRealApp(appUrl, currentApp, password);
        }
      } else {
        await resetServices({ fakeUrl, relayUrl, appUrl });
      }
      const timeoutMs = (testDef.maxSeconds || 110) * 1000 + 15000;
      const run = await runTestProcess(testDef, testEnv, { timeoutMs });
      const ok = Boolean(run.result?.ok) && run.code === 0 && !run.timedOut;
      const label = ok ? "PASS" : "FAIL";
      console.log(`${label} ${testDef.id} — ${testDef.title} (${(run.durationMs / 1000).toFixed(1)}s)`);
      if (!ok) {
        if (run.timedOut) console.log(`  killed after timeout`);
        for (const p of run.result?.problems || []) console.log(`  problem: ${p}`);
        if (process.env.SOFTPHONE_VERBOSE === "1" && run.out) {
          console.log("  output:\n" + run.out.split("\n").slice(-60).map((l) => "    " + l).join("\n"));
        }
        if (process.env.SOFTPHONE_VERBOSE === "1" && currentApp?.logs?.length) {
          const all = currentApp.logs.join("").split("\n").filter((l) => l.trim());
          const interesting = all.filter((l) => /POST|webhook|error|Error|warn|WARN|fail|stream/i.test(l) && !/GET \/api\/state/.test(l)).slice(-40);
          console.log("  app log interesting:\n" + interesting.map((l) => "    " + l).join("\n"));
        }
        if (process.env.SOFTPHONE_VERBOSE === "1") {
          try {
            const fc = await (await fetch(fakeUrl + "/local/calls")).json();
            console.log("  fake calls: " + JSON.stringify(fc.calls));
            console.log("  fake webhooks: " + JSON.stringify(fc.webhooks.map((w) => w.eventType + ":" + w.status)));
            console.log("  fake commands: " + JSON.stringify(fc.commands.map((c) => c.action)));
          } catch (error) {
            console.log("  fake dump failed: " + error.message);
          }
        }
        if (!run.result && run.out) console.log("  output:\n" + run.out.split("\n").map((l) => "    " + l).join("\n"));
        if (run.err) console.log("  stderr:\n" + run.err.split("\n").slice(process.env.SOFTPHONE_DEBUG_NAV === "1" ? -200 : -12).map((l) => "    " + l).join("\n"));
      } else if (process.env.SOFTPHONE_VERBOSE === "1" && run.out) {
        console.log(run.out.split("\n").map((l) => "  " + l).join("\n"));
      } else {
        const delayLine = run.out.split("\n").find((l) => l.trim().startsWith("delay:"));
        if (delayLine) console.log("  " + delayLine.trim());
      }
      summary.push({ id: testDef.id, ok, durationMs: run.durationMs, problems: run.result?.problems || [], checks: run.result?.checks?.length || 0, mode: run.result?.mode || "local" });
      if (currentApp) await stopChild(currentApp);
      await resetServices({ fakeUrl, relayUrl, appUrl: useRealApp ? null : appUrl });
    }

    const passed = summary.filter((s) => s.ok).length;
    console.log(`\nLocal summary: ${passed}/${summary.length} passed`);
    for (const s of summary) console.log(`  ${s.ok ? "PASS" : "FAIL"} ${s.id} (${(s.durationMs / 1000).toFixed(1)}s)`);
    exitCode = passed === summary.length ? 0 : 1;
  } catch (error) {
    console.error("run-all error: " + String(error.message || error));
    for (const c of children) {
      const tail = (c.logs || []).join("").trim().split("\n").slice(-8);
      if (tail.length) console.error(`--- ${c.label} log tail ---\n` + tail.join("\n"));
    }
    exitCode = 1;
  } finally {
    await cleanup();
  }
  process.exit(exitCode);
}

main().catch(async (error) => {
  console.error(String(error.stack || error));
  process.exit(1);
});
