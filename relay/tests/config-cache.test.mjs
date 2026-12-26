// Config cache tests: parallel secret reads, shared read, 5-minute reuse,
// background refresh with the kept value served, and never keeping failures.
import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createConfigCache, readRelayConfig, CONFIG_TTL_MS, CONFIG_READ_TIMEOUT_MS } from "../src/config-cache.mjs";

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const FULL = { secret: "relay-secret-1", pub: "pub-key-1", appUrl: "https://app.test" };
const NEXT = { secret: "relay-secret-2", pub: "pub-key-2", appUrl: "https://app2.test" };

function deferred() {
  let resolve, reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function clock(start = 1_000_000) {
  let t = start;
  return { now: () => t, advance: (ms) => { t += ms; } };
}

test("parallel: the two secrets are read together and APP_PUBLIC_URL supplies the site URL", async () => {
  const seen = [];
  const gates = [];
  const values = {
    SOFTPHONE_RELAY_SECRET: FULL.secret,
    TELNYX_PUBLIC_KEY: FULL.pub,
  };
  const env = {
    APP_PUBLIC_URL: FULL.appUrl,
    SECRETS: {
      get(name) {
        seen.push(name);
        return new Promise((resolve) => {
          gates.push(() => resolve(values[name]));
        });
      },
    },
  };
  const pending = readRelayConfig(env, {});
  await sleep(0);
  assert.equal(gates.length, 2, "both secret reads started before either finished");
  for (const gate of gates) gate();
  const config = await pending;
  assert.deepEqual(
    { secret: config.secret, pub: config.pub, appUrl: config.appUrl },
    FULL,
  );
  assert.equal(config.ok, true);
  assert.deepEqual(seen.sort(), ["SOFTPHONE_RELAY_SECRET", "TELNYX_PUBLIC_KEY"]);
});

test("a missing APP_PUBLIC_URL shared setting is not ready", async () => {
  const env = {
    SECRETS: {
      async get(name) {
        if (name === "SOFTPHONE_RELAY_SECRET") return FULL.secret;
        if (name === "TELNYX_PUBLIC_KEY") return FULL.pub;
        return "";
      },
    },
  };
  const config = await readRelayConfig(env, {});
  assert.equal(config.ok, false);
  assert.equal(config.appUrl, "");
  assert.equal(config.secret, FULL.secret);
});

test("one read is shared by many requests and reused for five minutes", async () => {
  const c = clock();
  let reads = 0;
  let gate = null;
  const cache = createConfigCache({
    now: c.now,
    read: async () => {
      reads += 1;
      await (gate || Promise.resolve());
      return FULL;
    },
  });
  gate = deferred();
  const many = Array.from({ length: 12 }, () => cache.get("env"));
  await sleep(0);
  assert.equal(reads, 1, "concurrent callers share one read");
  gate.resolve();
  for (const result of await Promise.all(many)) assert.deepEqual(result, FULL);
  // Sequential callers inside the window do not read again.
  for (let i = 0; i < 5; i++) assert.deepEqual(await cache.get("env"), FULL);
  assert.equal(reads, 1);
  c.advance(CONFIG_TTL_MS - 1);
  assert.deepEqual(await cache.get("env"), FULL);
  assert.equal(reads, 1, "still kept just before five minutes");
});

test("failed or empty reads are never kept and the next request tries again", async () => {
  const c = clock();
  let reads = 0;
  let mode = "throw";
  const cache = createConfigCache({
    now: c.now,
    read: async () => {
      reads += 1;
      if (mode === "throw") throw new Error("secret store down: " + FULL.secret);
      if (mode === "empty") return { secret: "", pub: FULL.pub, appUrl: FULL.appUrl };
      if (mode === "partial") return { secret: FULL.secret, pub: "", appUrl: FULL.appUrl };
      if (mode === "notok") return { secret: FULL.secret, pub: FULL.pub, appUrl: FULL.appUrl, ok: false };
      return FULL;
    },
  });
  for (const failure of ["throw", "empty", "partial", "notok"]) {
    mode = failure;
    const before = reads;
    const config = await cache.get("env");
    assert.equal(typeof config, "object");
    assert.equal(reads, before + 2, `${failure}: first read plus one fresh retry`);
    if (failure === "throw" || failure === "empty") assert.equal(config.secret, "");
    else assert.equal(config.secret, FULL.secret);
    // Not kept: the very next call reads again in the same millisecond.
    const again = await cache.get("env");
    assert.equal(reads, before + 4, `${failure}: not kept`);
    assert.equal(again.secret, config.secret);
  }
  mode = "ok";
  assert.deepEqual(await cache.get("env"), FULL);
  const afterGood = reads;
  assert.deepEqual(await cache.get("env"), FULL);
  assert.equal(reads, afterGood, "a good read is kept");
});

test("expired value is served at once while one background refresh runs", async () => {
  const c = clock();
  let reads = 0;
  let next = deferred();
  let nextValue = NEXT;
  const cache = createConfigCache({
    now: c.now,
    read: async () => {
      reads += 1;
      if (reads === 1) return FULL;
      return next.promise;
    },
  });
  assert.deepEqual(await cache.get("env"), FULL);
  assert.equal(reads, 1);
  c.advance(CONFIG_TTL_MS);
  // Expired: answer with the old value immediately, refresh in background.
  const during = await Promise.race([
    cache.get("env"),
    sleep(50).then(() => "timeout"),
  ]);
  assert.deepEqual(during, FULL, "old value used while refreshing");
  assert.equal(reads, 2, "refresh started");
  // More requests while the refresh is pending still get the old value and do
  // not start another read.
  c.advance(1000);
  for (let i = 0; i < 3; i++) assert.deepEqual(await cache.get("env"), FULL);
  assert.equal(reads, 2);
  next.resolve(nextValue);
  await sleep(0);
  // The refreshed value is now kept for a fresh five minutes.
  assert.deepEqual(await cache.get("env"), NEXT);
  assert.equal(reads, 2);
  c.advance(CONFIG_TTL_MS - 1);
  assert.deepEqual(await cache.get("env"), NEXT);
  assert.equal(reads, 2);
});

test("a failed background refresh keeps the old value and the next request retries", async () => {
  const c = clock();
  let reads = 0;
  const cache = createConfigCache({
    now: c.now,
    read: async () => {
      reads += 1;
      if (reads === 1) return FULL;
      if (reads === 2) return { secret: "", pub: "", appUrl: "" };
      if (reads === 3) throw new Error("down");
      return NEXT;
    },
  });
  assert.deepEqual(await cache.get("env"), FULL);
  c.advance(CONFIG_TTL_MS);
  assert.deepEqual(await cache.get("env"), FULL, "old value served while refresh fails");
  await sleep(0);
  assert.equal(reads, 2);
  assert.deepEqual(await cache.get("env"), FULL, "old value still served after empty refresh");
  await sleep(0);
  assert.equal(reads, 3);
  assert.deepEqual(await cache.get("env"), FULL, "old value still served after thrown refresh");
  await sleep(0);
  assert.equal(reads, 4);
  assert.deepEqual(await cache.get("env"), NEXT, "next good refresh replaces it");
});

test("read limit is 3 seconds by default", () => {
  assert.equal(CONFIG_READ_TIMEOUT_MS, 3000);
});

test("a hung first read times out, is not kept, and a waiting request recovers with one fresh read", async () => {
  let calls = 0;
  const cache = createConfigCache({
    readTimeoutMs: 30,
    read: async () => {
      calls += 1;
      if (calls === 1) return new Promise(() => {});
      return FULL;
    },
  });
  const first = cache.get("env");
  const waiting = cache.get("env");
  await sleep(0);
  assert.equal(calls, 1, "the second request waited on the shared read");
  const [a, b] = await Promise.all([first, waiting]);
  assert.equal(calls, 2, "one fresh read after the hung read timed out");
  assert.deepEqual(a, FULL);
  assert.deepEqual(b, FULL);
});

test("a read that hangs twice answers not_configured, then the next request starts its own read", async () => {
  let calls = 0;
  const cache = createConfigCache({
    readTimeoutMs: 25,
    read: async () => {
      calls += 1;
      if (calls <= 2) return new Promise(() => {});
      return FULL;
    },
  });
  const started = Date.now();
  const failed = await cache.get("env");
  const elapsed = Date.now() - started;
  assert.equal(failed.secret, "");
  assert.equal(failed.pub, "");
  assert.equal(failed.appUrl, "");
  assert.equal(calls, 2, "shared read plus one fresh retry");
  assert.ok(elapsed >= 35, "waited for both read limits, got " + elapsed);
  assert.ok(elapsed < 1000, "gave up promptly, took " + elapsed);
  const recovered = await cache.get("env");
  assert.equal(calls, 3, "next request starts a read after inflight was cleared");
  assert.deepEqual(recovered, FULL);
});

test("a hung refresh keeps the old value and the next request refreshes again", async () => {
  const c = clock();
  let calls = 0;
  const cache = createConfigCache({
    now: c.now,
    readTimeoutMs: 25,
    read: async () => {
      calls += 1;
      if (calls === 1) return FULL;
      if (calls === 2) return new Promise(() => {});
      return NEXT;
    },
  });
  assert.deepEqual(await cache.get("env"), FULL);
  c.advance(CONFIG_TTL_MS);
  assert.deepEqual(await cache.get("env"), FULL, "old value served while refresh hangs");
  assert.equal(calls, 2);
  await sleep(60);
  // After the refresh timed out the old value is still kept and inflight is
  // clear, so the next request starts another refresh and gets the old value.
  assert.deepEqual(await cache.get("env"), FULL);
  assert.equal(calls, 3, "next request started a new refresh");
  await sleep(0);
  assert.deepEqual(await cache.get("env"), NEXT, "new value replaces the old one");
  assert.equal(calls, 3);
});

test("a hung read timer does not keep the node process alive", () => {
  const cacheUrl = new URL("../src/config-cache.mjs", import.meta.url).href;
  const script = [
    `import { createConfigCache } from ${JSON.stringify(cacheUrl)};`,
    "const cache = createConfigCache({ readTimeoutMs: 5000, read: () => new Promise(() => {}) });",
    'cache.get("env");',
    'console.log("started");',
  ].join("\n");
  const started = Date.now();
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT;
  const result = spawnSync(process.execPath, ["--input-type=module", "-e", script], {
    encoding: "utf8",
    timeout: 3000,
    env,
  });
  const elapsed = Date.now() - started;
  assert.equal(result.status, 0, "process exited on its own: " + (result.error?.message || result.stderr));
  assert.match(String(result.stdout), /started/);
  assert.ok(elapsed < 2000, "unref timer let the process exit at once, took " + elapsed);
});
