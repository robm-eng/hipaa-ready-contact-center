import test from "node:test";
import assert from "node:assert/strict";
import {
  centerFetch,
  hostedConfigMissing,
  resetHostedConfigLog,
} from "../lib/center/edge/http.mjs";
import { signControlHeaders } from "../relay/src/contract.mjs";
import { MemoryStore } from "../lib/center/store.mjs";
import { openCenter } from "../lib/center/center.mjs";
import { featureSwitches } from "../lib/access.mjs";

const ENV_KEYS = [
  "CENTER_SECRET",
  "TELNYX_API_KEY",
  "APP_PUBLIC_URL",
  "CC_PERSON_LOGIN",
  "CC_TRANSFERS",
  "CC_BUSY_LINES",
  "CC_CALLBACKS",
];
const SECRET = "s".repeat(32);

function withEnv(t, values) {
  const previous = {};
  for (const key of ENV_KEYS) {
    previous[key] = process.env[key];
  }
  for (const key of ENV_KEYS) {
    if (values[key] === undefined) delete process.env[key];
    else process.env[key] = values[key];
  }
  resetHostedConfigLog();
  t.after(() => {
    for (const key of ENV_KEYS) {
      if (previous[key] === undefined) delete process.env[key];
      else process.env[key] = previous[key];
    }
    resetHostedConfigLog();
  });
}

function captureWarnings(t) {
  const warnings = [];
  const original = console.warn;
  console.warn = (...args) => {
    warnings.push(args);
  };
  t.after(() => {
    console.warn = original;
  });
  return warnings;
}

function fakeEnv({
  centerHealth = { ok: true, missing: [] },
  senderHealth = { ok: true, missing: [] },
} = {}) {
  const calls = [];
  const healthCalls = [];
  const stub = {
    async health() {
      healthCalls.push("center");
      return centerHealth;
    },
    async ask(name, args) {
      calls.push(["ask", name, args]);
      return { asked: name, args };
    },
    async changes(since) {
      calls.push(["changes", since]);
      return { version: 1, changed: true, type: "app.bootstrap" };
    },
    async press(args) {
      calls.push(["press", args]);
      return { ok: true };
    },
    async submit(event) {
      calls.push(["submit", event]);
      return { duplicate: false };
    },
    async resync() {
      calls.push(["resync"]);
    },
  };
  const kicks = [];
  const senderStub = {
    async health() {
      healthCalls.push("sender");
      return senderHealth;
    },
    kick: () => kicks.push(Date.now()),
  };
  const env = {
    CENTER: { idFromName: () => stub },
    SENDER: { idFromName: () => senderStub },
    ROOMS: null,
  };
  return { env, calls, kicks, healthCalls };
}

function post(path, payload, { secret = SECRET, ts } = {}) {
  const raw = JSON.stringify(payload);
  const headers =
    ts === undefined
      ? signControlHeaders(secret, raw)
      : signControlHeaders(secret, raw, ts);
  return new Request(`https://cc-center.test${path}`, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: raw,
  });
}

function secretStats(ms = 0, failures = 0) {
  return {
    secretRead: { ms, failures },
    secretReadMs: ms,
    secretReadFailures: failures,
    lastSecretReadMs: ms,
  };
}

test("hosted health answers 503 with the missing config names and logs them", async (t) => {
  withEnv(t, {});
  const warnings = captureWarnings(t);
  assert.deepEqual(hostedConfigMissing(), [
    "APP_PUBLIC_URL",
    "CENTER_SECRET",
    "TELNYX_API_KEY",
  ]);
  const { env } = fakeEnv();
  const response = await centerFetch(new Request("https://cc-center.test/health"), env);
  assert.equal(response.status, 503);
  assert.deepEqual(await response.json(), {
    ok: false,
    name: "cc-center",
    host: "edge",
    missing: ["APP_PUBLIC_URL", "CENTER_SECRET", "TELNYX_API_KEY"],
    workloads: {
      function: {
        ok: false,
        missing: ["APP_PUBLIC_URL", "CENTER_SECRET", "TELNYX_API_KEY"],
        ...secretStats(),
      },
      center: { ok: true, missing: [], ...secretStats() },
      sender: { ok: true, missing: [], ...secretStats() },
    },
    copy: { ofLive: false },
    switches: featureSwitches(process.env),
    activeCalls: 0,
  });
  assert.ok(
    warnings.some(
      (args) =>
        args[0] === "center_config_missing" &&
        Array.isArray(args[1]?.missing) &&
        args[1].missing.includes("TELNYX_API_KEY") &&
        args[1].missing.includes("APP_PUBLIC_URL") &&
        args[1].missing.includes("CENTER_SECRET"),
    ),
    "missing names are logged",
  );
  // A healthy configuration answers 200 with the original shape.
  process.env.CENTER_SECRET = SECRET;
  process.env.TELNYX_API_KEY = "test-key";
  process.env.APP_PUBLIC_URL = "https://cc.test";
  resetHostedConfigLog();
  const healthy = await centerFetch(new Request("https://cc-center.test/health"), env);
  assert.equal(healthy.status, 200);
  assert.deepEqual(await healthy.json(), {
    ok: true,
    name: "cc-center",
    host: "edge",
    workloads: {
      function: { ok: true, missing: [], ...secretStats() },
      center: { ok: true, missing: [], ...secretStats() },
      sender: { ok: true, missing: [], ...secretStats() },
    },
    copy: { ofLive: false },
    switches: featureSwitches(process.env),
    activeCalls: 0,
  });
});

test("hosted health asks the CENTER and SENDER actors and lists what each one is missing", async (t) => {
  withEnv(t, {
    CENTER_SECRET: SECRET,
    TELNYX_API_KEY: "test-key",
    APP_PUBLIC_URL: "https://cc.test",
  });
  const warnings = captureWarnings(t);
  const { env, healthCalls } = fakeEnv({
    centerHealth: { ok: false, missing: ["TELNYX_API_KEY", "SOFTPHONE_RELAY_SECRET"] },
    senderHealth: { ok: false, missing: ["TELNYX_API_KEY"] },
  });
  const response = await centerFetch(new Request("https://cc-center.test/health"), env);
  assert.equal(response.status, 503);
  assert.deepEqual(healthCalls.sort(), ["center", "sender"], "both actors were asked");
  const body = await response.json();
  assert.equal(body.ok, false);
  assert.deepEqual(body.missing, [
    "SOFTPHONE_RELAY_SECRET",
    "TELNYX_API_KEY",
  ]);
  assert.deepEqual(body.workloads, {
    function: { ok: true, missing: [], ...secretStats() },
    center: {
      ok: false,
      missing: ["SOFTPHONE_RELAY_SECRET", "TELNYX_API_KEY"],
      ...secretStats(),
    },
    sender: { ok: false, missing: ["TELNYX_API_KEY"], ...secretStats() },
  });
  assert.ok(
    warnings.some(
      (args) =>
        args[0] === "center_config_missing" &&
        args[1]?.workloads?.center?.missing?.includes("SOFTPHONE_RELAY_SECRET") &&
        args[1]?.workloads?.sender?.missing?.includes("TELNYX_API_KEY"),
    ),
    "the per-workload names are logged",
  );
});

test("hosted health reports each workload's secret-read ms and failure count without values", async (t) => {
  withEnv(t, {
    CENTER_SECRET: SECRET,
    TELNYX_API_KEY: "test-key",
    APP_PUBLIC_URL: "https://cc.test",
  });
  const { env } = fakeEnv({
    centerHealth: {
      ok: true,
      missing: [],
      activeCalls: 2,
      secretRead: { ms: 153.4, failures: 3 },
      secretReadMs: "super-secret-value-never-output",
    },
    senderHealth: {
      ok: true,
      missing: [],
      secretReadMs: 82.6,
      secretReadFailures: 1,
    },
  });
  const response = await centerFetch(new Request("https://cc-center.test/health"), env);
  assert.equal(response.status, 200);
  const text = await response.text();
  assert.equal(text.includes("super-secret-value-never-output"), false, "no secret values in health");
  const body = JSON.parse(text);
  assert.deepEqual(body.workloads.center.secretRead, { ms: 153, failures: 3 });
  assert.equal(body.workloads.center.secretReadMs, 153);
  assert.equal(body.workloads.center.secretReadFailures, 3);
  assert.equal(body.workloads.center.activeCalls, 2);
  assert.deepEqual(body.workloads.sender.secretRead, { ms: 83, failures: 1 });
  assert.equal(body.workloads.sender.secretReadMs, 83);
  assert.equal(body.workloads.sender.secretReadFailures, 1);
  assert.deepEqual(body.workloads.function.secretRead, { ms: 0, failures: 0 });
});

test("hosted health refuses a placeholder APP_PUBLIC_URL by name", async (t) => {
  withEnv(t, {
    CENTER_SECRET: SECRET,
    TELNYX_API_KEY: "test-key",
    APP_PUBLIC_URL: "REPLACE_WITH_SITE_URL",
  });
  const warnings = captureWarnings(t);
  const { env } = fakeEnv();
  const response = await centerFetch(new Request("https://cc-center.test/health"), env);
  assert.equal(response.status, 503);
  const body = await response.json();
  assert.equal(body.ok, false);
  assert.deepEqual(body.workloads.function.missing, ["APP_PUBLIC_URL"]);
  assert.ok(warnings.some((args) => args[0] === "center_config_missing"));
});

test("hosted center refuses /submit and /press with 503 when live config is missing, keeps /ask and /changes working", async (t) => {
  withEnv(t, { CENTER_SECRET: SECRET });
  const warnings = captureWarnings(t);
  const { env, calls } = fakeEnv();

  const ask = await centerFetch(post("/ask", { name: "state", args: { light: true } }), env);
  assert.equal(ask.status, 200);
  assert.equal((await ask.json()).result.asked, "state");
  const changes = await centerFetch(post("/changes", { since: 0 }), env);
  assert.equal(changes.status, 200);
  assert.equal((await changes.json()).result.type, "app.bootstrap");

  const submit = await centerFetch(
    post("/submit", { event: { id: "evt-1", type: "app.bootstrap", records: {} } }),
    env,
  );
  assert.equal(submit.status, 503);
  const submitBody = await submit.json();
  assert.equal(submitBody.code, "CENTER_NOT_CONFIGURED");
  assert.deepEqual(submitBody.missing, ["APP_PUBLIC_URL", "TELNYX_API_KEY"]);
  assert.equal(
    calls.some(([method]) => method === "submit"),
    false,
    "refused submit never reaches the Center actor",
  );

  const press = await centerFetch(post("/press", { args: { kind: "answer" } }), env);
  assert.equal(press.status, 503);
  assert.deepEqual((await press.json()).missing, ["APP_PUBLIC_URL", "TELNYX_API_KEY"]);
  assert.equal(
    calls.some(([method]) => method === "press"),
    false,
    "refused press never reaches the Center actor",
  );

  assert.ok(
    warnings.some(
      (args) =>
        args[0] === "center_config_missing" &&
        args[1]?.missing?.includes("TELNYX_API_KEY") &&
        args[1]?.missing?.includes("APP_PUBLIC_URL"),
    ),
  );

  // An unsigned request still fails the signature check before the config refusal.
  const unsigned = await centerFetch(
    new Request("https://cc-center.test/submit", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ event: { id: "evt-2" } }),
    }),
    env,
  );
  assert.equal(unsigned.status, 401);
});

test("hosted center without CENTER_SECRET answers 503 not_configured with the missing name", async (t) => {
  withEnv(t, { TELNYX_API_KEY: "test-key", APP_PUBLIC_URL: "https://cc.test" });
  const { env } = fakeEnv();
  const response = await centerFetch(post("/submit", { event: { id: "evt-1" } }), env);
  assert.equal(response.status, 503);
  const body = await response.json();
  assert.equal(body.error, "not_configured");
  assert.deepEqual(body.missing, ["CENTER_SECRET"]);
});

test("hosted center reads CENTER_SECRET one way from process.env and refuses anything under 32 characters", async (t) => {
  withEnv(t, { TELNYX_API_KEY: "test-key", APP_PUBLIC_URL: "https://cc.test" });
  const { env, calls } = fakeEnv();
  env.CENTER_SECRET = { value: SECRET };
  const health = await centerFetch(new Request("https://cc-center.test/health"), env);
  assert.equal(health.status, 503);
  assert.deepEqual((await health.json()).missing, ["CENTER_SECRET"]);
  const submit = await centerFetch(
    post("/submit", { event: { id: "evt-binding-object" } }, { secret: SECRET }),
    env,
  );
  assert.equal(submit.status, 503, "a binding object is never turned into text or used");
  assert.deepEqual((await submit.json()).missing, ["CENTER_SECRET"]);
  assert.equal(calls.length, 0);

  // A binding env value is not a secret source either: only process.env counts.
  env.CENTER_SECRET = SECRET;
  const bound = await centerFetch(
    post("/submit", { event: { id: "evt-binding-only" } }, { secret: SECRET }),
    env,
  );
  assert.equal(bound.status, 503);
  assert.deepEqual((await bound.json()).missing, ["CENTER_SECRET"]);
  assert.equal(calls.length, 0);

  // Short strings are not accepted, even when signed with the same value.
  process.env.CENTER_SECRET = "short-secret";
  resetHostedConfigLog();
  const shortHealth = await centerFetch(new Request("https://cc-center.test/health"), env);
  assert.equal(shortHealth.status, 503);
  assert.deepEqual((await shortHealth.json()).missing, ["CENTER_SECRET"]);
  const shortSubmit = await centerFetch(
    post("/submit", { event: { id: "evt-short" } }, { secret: "short-secret" }),
    env,
  );
  assert.equal(shortSubmit.status, 503);
  assert.deepEqual((await shortSubmit.json()).missing, ["CENTER_SECRET"]);
  assert.equal(calls.length, 0);

  process.env.CENTER_SECRET = SECRET;
  resetHostedConfigLog();
  const ok = await centerFetch(new Request("https://cc-center.test/health"), env);
  assert.equal(ok.status, 200);
});

test("hosted center refuses stale timestamps and bad signatures, and a repeated signed submit changes nothing", async (t) => {
  withEnv(t, { CENTER_SECRET: SECRET, TELNYX_API_KEY: "test-key", APP_PUBLIC_URL: "https://cc.test" });
  const store = new MemoryStore({ records: { meta: { schema: 1 } } });
  const center = await openCenter({
    store,
    plans: {
      "test.inc": (state) => {
        const n = Number(state["test:inc"]?.n ?? 0) + 1;
        return { changes: { "test:inc": { n } }, result: { n } };
      },
    },
  });
  const env = {
    CENTER: {
      idFromName: () => ({
        submit: (event) => center.submit(event),
        resync: () => center.resync(),
        changes: (since) => center.changes?.(since),
      }),
    },
    SENDER: { idFromName: () => ({ kick() {} }) },
    ROOMS: null,
  };
  const event = { id: "evt-replay", type: "test.inc" };
  const nowSec = Math.floor(Date.now() / 1000);

  const old = await centerFetch(
    post("/submit", { event }, { ts: nowSec - 120 }),
    env,
  );
  assert.equal(old.status, 401);
  assert.equal((await old.json()).error, "stale_ts");
  const future = await centerFetch(
    post("/submit", { event }, { ts: nowSec + 120 }),
    env,
  );
  assert.equal(future.status, 401);
  assert.equal((await future.json()).error, "stale_ts");
  const wrong = await centerFetch(
    post("/submit", { event }, { secret: "w".repeat(32) }),
    env,
  );
  assert.equal(wrong.status, 401);
  assert.equal((await wrong.json()).error, "bad_sig");
  assert.equal(center.read()["test:inc"], undefined, "refused requests change nothing");

  const first = await centerFetch(post("/submit", { event }), env);
  assert.equal(first.status, 200);
  assert.equal((await first.json()).result.duplicate, false);
  assert.equal(center.read()["test:inc"].n, 1);
  const version = center.version;

  const replay = await centerFetch(post("/submit", { event }), env);
  assert.equal(replay.status, 200);
  const replayBody = await replay.json();
  assert.equal(replayBody.result.duplicate, true);
  assert.equal(replayBody.result.version, version);
  assert.equal(center.read()["test:inc"].n, 1, "a repeated signed request changes nothing");
  assert.equal(center.version, version);
});
