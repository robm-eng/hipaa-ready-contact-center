import test from "node:test";
import assert from "node:assert/strict";
import {
  ACTOR_ENV_VARS,
  ACTOR_SECRETS,
  ACTOR_SETTINGS_RETRY_MS,
  ACTOR_SETTINGS_TTL_MS,
  actorConfigMissing,
  actorEnv,
  createActorSettingsCache,
  requireActorSetting,
} from "../lib/center/edge/actor-env.mjs";

test("actorEnv reads secrets through env.SECRETS.get and [env_vars] from processEnv", async () => {
  const reads = [];
  const values = {
    TELNYX_API_KEY: "test-key",
    SOFTPHONE_RELAY_SECRET: "relay-secret",
  };
  const processEnv = {};
  for (const name of ACTOR_ENV_VARS) {
    processEnv[name] = name === "APP_PUBLIC_URL"
      ? "https://app.example.test"
      : name === "SOFTPHONE_RELAY_URL"
        ? "https://relay.example.test"
        : name === "CENTER_RELAY_URL"
          ? "https://center-relay.example.test"
          : `value-${name}`;
  }
  const env = {
    SECRETS: {
      async get(name) {
        reads.push(name);
        return values[name];
      },
    },
    DB: { marker: "db-handle" },
  };
  const settings = await actorEnv(env, processEnv);
  assert.deepEqual(reads.sort(), [...ACTOR_SECRETS].sort());
  for (const name of ACTOR_SECRETS) assert.equal(settings[name], values[name]);
  for (const name of ACTOR_ENV_VARS) assert.equal(settings[name], processEnv[name]);
  assert.equal(settings.DB, env.DB);
  assert.deepEqual(actorConfigMissing(settings), []);
  assert.equal(settings.require("TELNYX_API_KEY"), "test-key");
});

test("actorEnv leaves missing settings empty, names them, and refuses to guess", async () => {
  const env = {
    SECRETS: {
      async get(name) {
        if (name === "TELNYX_API_KEY") return "test-key";
        throw new Error("secret store unavailable");
      },
    },
  };
  const settings = await actorEnv(env, { APP_PUBLIC_URL: "https://site.example.test" });
  assert.equal(settings.TELNYX_API_KEY, "test-key");
  assert.equal(settings.SOFTPHONE_RELAY_SECRET, "");
  assert.ok(settings.missing.includes("SOFTPHONE_RELAY_SECRET"));
  assert.ok(settings.missing.includes("APP_PUBLIC_URL") === false);
  for (const name of ACTOR_ENV_VARS) {
    if (name !== "APP_PUBLIC_URL") assert.ok(settings.missing.includes(name), name);
  }
  assert.throws(
    () => requireActorSetting(settings, "SOFTPHONE_RELAY_SECRET"),
    (error) => {
      assert.equal(error.code, "CENTER_NOT_CONFIGURED");
      assert.deepEqual(error.missing, ["SOFTPHONE_RELAY_SECRET"]);
      assert.match(error.message, /SOFTPHONE_RELAY_SECRET/);
      return true;
    },
  );
  // A non-string binding value is never turned into text.
  const bound = await actorEnv(
    { SECRETS: { async get() { return { value: "object" }; } } },
    process.env,
  );
  assert.equal(bound.TELNYX_API_KEY, "");
  assert.ok(bound.missing.includes("TELNYX_API_KEY"));
});

test("actorEnv refuses placeholder or invalid URL settings by name", async () => {
  const env = {
    SECRETS: {
      async get(name) {
        return name === "TELNYX_API_KEY" ? "test-key" : "relay-secret";
      },
    },
  };
  for (const bad of ["", "REPLACE_WITH_SITE_URL", "<site-url>", "not a url", "ftp://site.test"]) {
    const settings = await actorEnv(env, {
      APP_PUBLIC_URL: bad,
      SOFTPHONE_RELAY_URL: "https://relay.example.test",
    });
    assert.equal(settings.APP_PUBLIC_URL, "", `placeholder ${JSON.stringify(bad)} is not kept`);
    assert.ok(settings.missing.includes("APP_PUBLIC_URL"), "missing names APP_PUBLIC_URL");
    assert.ok(actorConfigMissing(settings).includes("APP_PUBLIC_URL"));
    assert.throws(
      () => requireActorSetting(settings, "APP_PUBLIC_URL"),
      (error) => error.code === "CENTER_NOT_CONFIGURED" && error.missing.includes("APP_PUBLIC_URL"),
    );
  }
});

test("actor settings cache retries missing names after five seconds and keeps a complete result five minutes", async () => {
  let now = 1_000_000;
  let reads = 0;
  let failKey = true;
  const values = {
    TELNYX_API_KEY: "recovered-key",
    SOFTPHONE_RELAY_SECRET: "relay-secret",
  };
  const env = {
    SECRETS: {
      async get(name) {
        reads += 1;
        if (name === "TELNYX_API_KEY" && failKey) throw new Error("temporary secret failure");
        return values[name];
      },
    },
  };
  const processEnv = {
    APP_PUBLIC_URL: "https://site.example.test",
    SOFTPHONE_RELAY_URL: "https://relay.example.test",
    CC_PERSON_LOGIN: "0",
    CC_TRANSFERS: "0",
    CC_BUSY_LINES: "0",
    CC_CALLBACKS: "0",
  };
  const cache = createActorSettingsCache({
    read: () => actorEnv(env, processEnv),
    now: () => now,
  });
  const settings = await cache.get();
  assert.equal(settings.TELNYX_API_KEY, "");
  assert.deepEqual(actorConfigMissing(settings), ["TELNYX_API_KEY"]);
  const afterFirst = reads;

  now += ACTOR_SETTINGS_RETRY_MS - 1;
  assert.equal(await cache.get(), settings, "same stable settings object");
  assert.equal(reads, afterFirst, "missing settings were not read again inside five seconds");

  now += 1;
  failKey = false;
  const recovered = await cache.get();
  assert.equal(recovered, settings, "the stable settings object was updated in place");
  assert.equal(settings.TELNYX_API_KEY, "recovered-key");
  assert.deepEqual(actorConfigMissing(settings), []);
  assert.equal(settings.require("TELNYX_API_KEY"), "recovered-key");

  const afterRecovery = reads;
  now += ACTOR_SETTINGS_TTL_MS - 1;
  await cache.get();
  assert.equal(reads, afterRecovery, "a complete result is kept for five minutes");

  values.TELNYX_API_KEY = "rotated-key";
  now += 1;
  await cache.get();
  assert.equal(reads > afterRecovery, true, "an expired complete result starts one refresh");
  for (let i = 0; i < 4; i += 1) await new Promise((resolve) => setImmediate(resolve));
  assert.equal(settings.TELNYX_API_KEY, "rotated-key", "the changed secret arrives");
  assert.deepEqual(actorConfigMissing(settings), []);
});

test("actorEnv reads both secrets at once, times out at 1s per try, retries 3 times and logs safely", async () => {
  const startedNames = [];
  let release;
  const hang = new Promise((resolve) => { release = resolve; });
  const logs = [];
  const realWarn = console.warn;
  console.warn = (line) => logs.push(String(line));
  try {
    const env = {
      SECRETS: {
        get(name) {
          startedNames.push(name);
          if (name === "TELNYX_API_KEY") return new Promise(() => {});
          return new Promise((resolve, reject) => {
            setTimeout(() => reject(Object.assign(new Error("denied secret-value-should-not-log"), { code: "E_DENIED" })), 10);
          });
        },
      },
    };
    const at = Date.now();
    const settings = await actorEnv(env, {
      APP_PUBLIC_URL: "https://site.example.test",
      SOFTPHONE_RELAY_URL: "https://relay.example.test",
    });
    const elapsed = Date.now() - at;
    assert.equal(startedNames.filter((n) => n === "TELNYX_API_KEY").length, 3);
    assert.equal(startedNames.filter((n) => n === "SOFTPHONE_RELAY_SECRET").length, 3);
    assert.ok(startedNames.indexOf("TELNYX_API_KEY") < 2 && startedNames.indexOf("SOFTPHONE_RELAY_SECRET") < 2, "both reads start together");
    assert.ok(elapsed >= 1000 && elapsed < 3600, `timeout is ~1s per try with short waits (${elapsed}ms)`);
    assert.equal(settings.TELNYX_API_KEY, "");
    assert.equal(settings.SOFTPHONE_RELAY_SECRET, "");
    assert.equal(logs.length, 6, "one log line per failed try");
    assert.ok(logs.some((l) => /TELNYX_API_KEY/.test(l) && /\bhung\b/.test(l) && /ms=\d+/.test(l)));
    assert.ok(logs.some((l) => /SOFTPHONE_RELAY_SECRET/.test(l) && /refused: E_DENIED/.test(l) && /ms=\d+/.test(l)));
    for (const line of logs) assert.equal(line.includes("secret-value-should-not-log"), false);
  } finally {
    console.warn = realWarn;
    release();
    await hang.catch(() => {});
  }
});

test("a usable CENTER_RELAY_URL counts for the required SOFTPHONE_RELAY_URL name", async () => {
  const env = {
    SECRETS: {
      async get(name) {
        return name === "TELNYX_API_KEY" ? "test-key" : "relay-secret";
      },
    },
  };
  const copySettings = await actorEnv(env, {
    APP_PUBLIC_URL: "https://copy.example.test",
    CENTER_RELAY_URL: "https://copy-relay.example.test",
  });
  assert.ok(copySettings.missing.includes("SOFTPHONE_RELAY_URL") === false);
  assert.deepEqual(actorConfigMissing(copySettings), []);
  assert.equal(
    copySettings.require("SOFTPHONE_RELAY_URL"),
    "https://copy-relay.example.test",
    "the resolved relay URL is returned for the fallback name",
  );

  for (const bad of ["", "not a url", "REPLACE_WITH_RELAY_URL", "ftp://copy-relay.test"]) {
    const settings = await actorEnv(env, {
      APP_PUBLIC_URL: "https://copy.example.test",
      CENTER_RELAY_URL: bad,
    });
    assert.ok(settings.missing.includes("SOFTPHONE_RELAY_URL"), `fallback ${JSON.stringify(bad)} does not count`);
    assert.ok(settings.missing.includes("CENTER_RELAY_URL"));
    const withOwn = await actorEnv(env, {
      APP_PUBLIC_URL: "https://copy.example.test",
      CENTER_RELAY_URL: bad,
      SOFTPHONE_RELAY_URL: "https://other-relay.example.test",
    });
    assert.ok(withOwn.missing.includes("SOFTPHONE_RELAY_URL") === false);
    assert.ok(withOwn.missing.includes("CENTER_RELAY_URL"));
  }

  const fallbackSettings = await actorEnv(env, {
    APP_PUBLIC_URL: "https://copy.example.test",
    SOFTPHONE_RELAY_URL: "https://fallback-relay.example.test",
  });
  assert.deepEqual(actorConfigMissing(fallbackSettings), []);
  assert.equal(fallbackSettings.require("SOFTPHONE_RELAY_URL"), "https://fallback-relay.example.test");
});

test("actor settings cache tracks last secret-read ms and failure count without values", async () => {
  let fail = true;
  const secretText = "super-secret-value-never-in-stats";
  const logs = [];
  const realWarn = console.warn;
  console.warn = (line) => logs.push(String(line));
  try {
    const env = {
      SECRETS: {
        async get(name) {
          if (name === "TELNYX_API_KEY" && fail) {
            throw Object.assign(new Error(secretText), { code: "E_TEMP" });
          }
          return name === "TELNYX_API_KEY" ? "test-key" : "relay-secret";
        },
      },
    };
    const cache = createActorSettingsCache({
      read: (stats) =>
        actorEnv(
          env,
          {
            APP_PUBLIC_URL: "https://site.example.test",
            CENTER_RELAY_URL: "https://copy-relay.example.test",
          },
          stats,
        ),
    });
    const first = await cache.get();
    assert.deepEqual(actorConfigMissing(first), ["TELNYX_API_KEY"]);
    const failedStats = cache.stats();
    assert.equal(failedStats.failures, 3, "one failure per failed secret read try");
    assert.equal(typeof failedStats.ms, "number");
    assert.ok(failedStats.ms >= 0);
    assert.equal(JSON.stringify(failedStats).includes(secretText), false);
    assert.equal(JSON.stringify(first).includes(secretText), false);

    fail = false;
    const secondCache = createActorSettingsCache({
      read: (stats) =>
        actorEnv(
          env,
          {
            APP_PUBLIC_URL: "https://site.example.test",
            CENTER_RELAY_URL: "https://copy-relay.example.test",
          },
          stats,
        ),
    });
    const recovered = await secondCache.get();
    assert.deepEqual(actorConfigMissing(recovered), []);
    const recoveredStats = secondCache.stats();
    assert.equal(recoveredStats.failures, 0);
    assert.equal(typeof recoveredStats.ms, "number");
  } finally {
    console.warn = realWarn;
  }
});

test("actorEnv logs empty reads and retries until a value arrives", async () => {
  let attempts = 0;
  const logs = [];
  const realWarn = console.warn;
  console.warn = (line) => logs.push(String(line));
  try {
    const env = {
      SECRETS: {
        async get(name) {
          if (name !== "TELNYX_API_KEY") return "relay-secret";
          attempts += 1;
          return attempts < 3 ? "   " : "good-key";
        },
      },
    };
    const settings = await actorEnv(env, {});
    assert.equal(attempts, 3);
    assert.equal(settings.TELNYX_API_KEY, "good-key");
    assert.equal(settings.SOFTPHONE_RELAY_SECRET, "relay-secret");
    assert.equal(logs.filter((l) => /TELNYX_API_KEY/.test(l)).length, 2);
    assert.ok(logs.every((l) => /empty/.test(l)));
  } finally {
    console.warn = realWarn;
  }
});
