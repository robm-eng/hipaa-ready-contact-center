import test from "node:test";
import assert from "node:assert/strict";
import { checkCopy } from "./copy-check.mjs";

const SITE = "https://copy-site.example.test";
const RELAY = "https://copy-relay.example.test";

function jsonResponse(body, status = 200, headers = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });
}

function htmlResponse(html, status = 200) {
  return new Response(html, { status, headers: { "content-type": "text/html" } });
}

function textResponse(text, status = 200) {
  return new Response(text, {
    status,
    headers: { "content-type": "application/javascript" },
  });
}

const SCRIPT_PATH = "/_next/static/chunks/app-test.js";

function pageHtml(version) {
  return `<!doctype html><html><head><meta name="x-cc-page-version" content="${version}"><script src="${SCRIPT_PATH}"></script></head><body></body></html>`;
}

function scriptText(version) {
  return `console.log("cc-page-version:${version}");`;
}

// Serves the copy health answers plus the site page, its shipped script and
// /api/state with one matching build version unless a test overrides one.
function healthyFetch({
  site = healthySite(),
  relay = healthyRelay(),
  version = "testbuild-1",
  html,
  script,
  stateVersion,
  stateHeaders,
  status = 401,
  onCall,
} = {}) {
  return async (url, init) => {
    if (onCall) onCall(url, init);
    if (url === `${SITE}/health?copy=1`) return jsonResponse(site);
    if (url === `${SITE}/`) return htmlResponse(html ?? pageHtml(version));
    if (url === `${SITE}${SCRIPT_PATH}`) return textResponse(script ?? scriptText(version));
    if (url === `${SITE}/api/state`) {
      const headers =
        stateHeaders !== undefined
          ? stateHeaders
          : stateVersion === null
            ? {}
            : { "x-cc-page-version": stateVersion ?? version };
      return jsonResponse({ error: "Sign in required." }, status, headers);
    }
    if (url === `${RELAY}/health`) return jsonResponse(relay);
    throw new Error(`unexpected URL ${url}`);
  };
}

function copyHealth(overrides = {}) {
  return {
    ofLive: true,
    allowedNumbers: 2,
    limits: {},
    problems: [],
    voiceApp: { expected: true, stored: true, matches: true },
    ...overrides,
  };
}

function healthySite(overrides = {}) {
  return {
    ok: true,
    service: "telnyx-voice-contact-center",
    config: {
      ok: true,
      missing: [],
      switches: { personLogin: true, transfers: false, busyLines: false },
      copy: copyHealth(),
      ...overrides,
    },
  };
}

function healthyRelay(overrides = {}) {
  return {
    ok: true,
    name: "cc-center",
    host: "edge",
    missing: [],
    switches: { personLogin: true, transfers: false, busyLines: false },
    copy: copyHealth(),
    activeCalls: 0,
    ...overrides,
  };
}

test("copy check passes when both /health are ready and nobody else is calling", async () => {
  const calls = [];
  const fetchImpl = healthyFetch({
    onCall: (url, init) => calls.push({ url, method: init?.method }),
  });
  const report = await checkCopy({
    siteUrl: SITE,
    relayUrl: RELAY,
    fetchImpl,
    quietFile: "/nonexistent-quiet",
    quietExists: () => false,
  });
  assert.equal(report.ok, true, report.lines.join("\n"));
  assert.deepEqual(
    calls.map((call) => call.url).sort(),
    [
      `${RELAY}/health`,
      `${SITE}/api/state`,
      `${SITE}/health?copy=1`,
      `${SITE}/`,
      `${SITE}${SCRIPT_PATH}`,
    ].sort(),
  );
  assert.ok(calls.every((call) => call.method === "GET"), "all copy checks are GET reads");
  assert.match(report.lines[0], /Copy check passed/);
  assert.ok(report.lines.some((line) => /active calls: 0/.test(line)));
  assert.ok(report.lines.some((line) => line.includes("testbuild-1")));
});

test("copy check says plainly what is missing and blocks while QUIET exists", async () => {
  const fetchImpl = healthyFetch({
    site: healthySite({
      ok: false,
      missing: ["CENTER_SECRET", "CC_SESSION_SECRET"],
      copy: copyHealth(),
    }),
  });
  const report = await checkCopy({
    siteUrl: SITE,
    relayUrl: RELAY,
    fetchImpl,
    quietFile: "/tmp/quiet",
    quietExists: () => false,
  });
  assert.equal(report.ok, false);
  assert.ok(report.problems.some((p) => p.code === "MISSING_CENTER_SECRET"));
  assert.ok(report.problems.some((p) => p.code === "MISSING_CC_SESSION_SECRET"));
  assert.ok(report.lines.some((line) => line.includes("shared site-to-relay signing secret")));

  let fetched = 0;
  const busy = await checkCopy({
    siteUrl: SITE,
    relayUrl: RELAY,
    fetchImpl: async () => {
      fetched += 1;
      return jsonResponse(healthyRelay());
    },
    quietFile: "/tmp/quiet",
    quietOverFile: "/nonexistent-quiet-over",
    quietExists: () => true,
    quietStat: (file) => {
      if (file.includes("quiet-over")) throw new Error("ENOENT");
      return { mtimeMs: 1000 };
    },
  });
  assert.equal(busy.ok, false);
  assert.ok(busy.problems.some((p) => p.code === "QUIET_PRESENT"));
  assert.equal(fetched, 0);

  // Same rule as the call tools: QUIET blocks only while it is newer than
  // ../.quiet-over. A .quiet-over at or after QUIET's time lifts the stop.
  const quietOlder = await checkCopy({
    siteUrl: SITE,
    relayUrl: RELAY,
    fetchImpl: healthyFetch(),
    quietFile: "/tmp/quiet",
    quietOverFile: "/tmp/.quiet-over",
    quietExists: () => true,
    quietStat: (file) => ({ mtimeMs: file.endsWith(".quiet-over") ? 2000 : 1000 }),
  });
  assert.equal(quietOlder.ok, true, quietOlder.lines.join("\n"));
  const quietSame = await checkCopy({
    siteUrl: SITE,
    relayUrl: RELAY,
    fetchImpl: healthyFetch(),
    quietFile: "/tmp/quiet",
    quietOverFile: "/tmp/.quiet-over",
    quietExists: () => true,
    quietStat: () => ({ mtimeMs: 1000 }),
  });
  assert.equal(quietSame.ok, true, quietSame.lines.join("\n"));
  const quietNewer = await checkCopy({
    siteUrl: SITE,
    relayUrl: RELAY,
    fetchImpl: healthyFetch(),
    quietFile: "/tmp/quiet",
    quietOverFile: "/tmp/.quiet-over",
    quietExists: () => true,
    quietStat: (file) => ({ mtimeMs: file.endsWith(".quiet-over") ? 1000 : 2000 }),
  });
  assert.equal(quietNewer.ok, false);
  assert.ok(quietNewer.problems.some((p) => p.code === "QUIET_PRESENT"));
  const quietNoOver = await checkCopy({
    siteUrl: SITE,
    relayUrl: RELAY,
    fetchImpl: healthyFetch(),
    quietFile: "/tmp/quiet",
    quietOverFile: "/tmp/.quiet-over",
    quietExists: () => true,
    quietStat: (file) => {
      if (file.includes("quiet-over")) throw new Error("ENOENT");
      return { mtimeMs: 2000 };
    },
  });
  assert.equal(quietNoOver.ok, false);
  assert.ok(quietNoOver.problems.some((p) => p.code === "QUIET_PRESENT"));
});

test("copy check refuses active calls, copy problems and mismatched switches", async () => {
  const fetchImpl = healthyFetch({
    site: healthySite({
      switches: { personLogin: true, transfers: true, busyLines: false },
      copy: {
        ofLive: true,
        allowedNumbers: 2,
        limits: {},
        problems: [{ code: "COPY_LIVE_DB_ROWS", message: "A test copy can't start on a database that holds live-site rows." }],
      },
    }),
    relay: healthyRelay({ activeCalls: 2, copy: copyHealth() }),
  });
  const report = await checkCopy({
    siteUrl: SITE,
    relayUrl: RELAY,
    fetchImpl,
    quietFile: "/nonexistent-quiet",
    quietExists: () => false,
  });
  assert.equal(report.ok, false);
  assert.ok(report.problems.some((p) => p.code === "CALLS_ACTIVE"));
  assert.ok(report.problems.some((p) => p.code === "COPY_LIVE_DB_ROWS"));
  assert.ok(report.problems.some((p) => p.code === "SWITCH_MISMATCH_transfers"));
});

test("copy check refuses when the copy flag is off or the relay cannot report active calls", async () => {
  const fetchImpl = healthyFetch({
    site: healthySite({ copy: { ofLive: false } }),
    relay: healthyRelay({ copy: { ofLive: false }, activeCalls: undefined }),
  });
  const report = await checkCopy({
    siteUrl: SITE,
    relayUrl: RELAY,
    fetchImpl,
    quietFile: "/nonexistent-quiet",
    quietExists: () => false,
  });
  assert.equal(report.ok, false);
  assert.ok(report.problems.some((p) => p.code === "COPY_FLAG_OFF"));
  assert.ok(report.problems.some((p) => p.code === "ACTIVE_CALLS_UNKNOWN"));
});

test("copy check asks about the saved voice app and refuses a mismatch after an import", async () => {
  const urls = [];
  const mismatchSite = healthySite({ copy: copyHealth({ voiceApp: { expected: true, stored: true, matches: false } }) });
  const mismatch = await checkCopy({
    siteUrl: SITE,
    relayUrl: RELAY,
    fetchImpl: healthyFetch({ site: mismatchSite, onCall: (url) => urls.push(url) }),
    quietFile: "/nonexistent-quiet",
    quietExists: () => false,
  });
  assert.equal(mismatch.ok, false);
  assert.equal(urls.includes(`${SITE}/health?copy=1`), true);
  const problem = mismatch.problems.find((p) => p.code === "VOICE_APP_MISMATCH");
  assert.ok(problem, mismatch.lines.join("\n"));
  assert.match(problem.message, /Setup/);
  assert.match(problem.message, /golive\/copy\/voice-app\.json/);
  assert.equal(/live-app-9/.test(JSON.stringify(mismatch)), false);

  const unknownSite = healthySite({ copy: copyHealth({ voiceApp: null }) });
  const unknown = await checkCopy({
    siteUrl: SITE,
    relayUrl: RELAY,
    fetchImpl: healthyFetch({ site: unknownSite }),
    quietFile: "/nonexistent-quiet",
    quietExists: () => false,
  });
  assert.equal(unknown.ok, false);
  assert.ok(unknown.problems.some((p) => p.code === "VOICE_APP_UNKNOWN"));

  const okSite = healthySite();
  const good = await checkCopy({
    siteUrl: SITE,
    relayUrl: RELAY,
    fetchImpl: healthyFetch({ site: okSite }),
    quietFile: "/nonexistent-quiet",
    quietExists: () => false,
  });
  assert.equal(good.ok, true, good.lines.join("\n"));
  assert.ok(good.lines.some((line) => /voice app/i.test(line)));
});

test("copy check fails when page, shipped scripts and /api/state disagree and gives the way back", async () => {
  const wayBack = (report, code) => {
    const problem = report.problems.find((p) => p.code === code);
    assert.ok(problem, `${code} missing: ${report.lines.join("\n")}`);
    assert.match(problem.message, /pack-site\.sh/);
    assert.match(problem.message, /build-version\.txt/);
    assert.match(problem.message, /dev/);
  };

  const htmlOld = await checkCopy({
    siteUrl: SITE,
    relayUrl: RELAY,
    fetchImpl: healthyFetch({ html: pageHtml("old-page") }),
    quietFile: "/nonexistent-quiet",
    quietExists: () => false,
  });
  assert.equal(htmlOld.ok, false);
  wayBack(htmlOld, "SITE_PAGE_VERSION_MISMATCH");

  const scriptOld = await checkCopy({
    siteUrl: SITE,
    relayUrl: RELAY,
    fetchImpl: healthyFetch({ script: scriptText("old-script") }),
    quietFile: "/nonexistent-quiet",
    quietExists: () => false,
  });
  assert.equal(scriptOld.ok, false);
  wayBack(scriptOld, "SITE_SCRIPT_VERSION_MISMATCH");

  const scriptMissing = await checkCopy({
    siteUrl: SITE,
    relayUrl: RELAY,
    fetchImpl: healthyFetch({ script: "console.log('nothing here');" }),
    quietFile: "/nonexistent-quiet",
    quietExists: () => false,
  });
  assert.equal(scriptMissing.ok, false);
  wayBack(scriptMissing, "SITE_SCRIPT_VERSION_MISSING");

  const stateMissing = await checkCopy({
    siteUrl: SITE,
    relayUrl: RELAY,
    fetchImpl: healthyFetch({ stateVersion: null }),
    quietFile: "/nonexistent-quiet",
    quietExists: () => false,
  });
  assert.equal(stateMissing.ok, false);
  wayBack(stateMissing, "SITE_STATE_VERSION_MISSING");

  const stateNewer = await checkCopy({
    siteUrl: SITE,
    relayUrl: RELAY,
    fetchImpl: healthyFetch({ stateVersion: "newer-build" }),
    quietFile: "/nonexistent-quiet",
    quietExists: () => false,
  });
  assert.equal(stateNewer.ok, false);
  wayBack(stateNewer, "SITE_PAGE_VERSION_MISMATCH");
  wayBack(stateNewer, "SITE_SCRIPT_VERSION_MISMATCH");
});
