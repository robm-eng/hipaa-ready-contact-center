import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  AFTER_STAGES,
  CENTER_RECORDS_COUNT_SQL,
  EXPECTED_SWITCHES,
  IMPORT_REQUEST_SQL,
  LIVE,
  REQUIRED_ACTORS,
  REQUIRED_WORKLOADS,
  checkLive,
  explainMissing,
  parseActors,
  parseCliJson,
  parseRevisions,
  rowsFromJson,
  runEdgeCli,
} from "./check-live.mjs";

const RELAY_ACTIVE = "aaaa11111111";
const RELAY_OLD = "bbbb22222222";
const SITE_ACTIVE = "cccc33333333";

function reply(status, body, headers = {}) {
  return {
    status,
    headers: new Headers(headers),
    async json() {
      if (body === undefined) throw new Error("no json body");
      return body;
    },
    async text() {
      return typeof body === "string" ? body : JSON.stringify(body ?? "");
    },
  };
}

function relayHealth(overrides = {}) {
  return {
    ok: true,
    name: "cc-audio-relay",
    host: "edge",
    missing: [],
    workloads: {
      function: { ok: true, missing: [] },
      center: { ok: true, missing: [] },
      sender: { ok: true, missing: [] },
    },
    copy: { ofLive: false },
    switches: { ...EXPECTED_SWITCHES },
    activeCalls: 0,
    relay: { ok: true, missing: [] },
    ...overrides,
  };
}

function siteHealth(overrides = {}) {
  return {
    ok: true,
    service: "telnyx-voice-contact-center",
    pageVersion: "testbuild-1",
    config: {
      ok: true,
      missing: [],
      switches: { ...EXPECTED_SWITCHES },
      copy: { ofLive: false },
      ...overrides,
    },
  };
}

function readiness(deep, missing = []) {
  const checks = {
    storage: { ok: true, detail: { kind: "edge-sqldb", writable: true } },
    storage_writable: { ok: true, detail: true },
    config: { ok: true, detail: { mode: "live", signatureEnforced: true } },
  };
  if (deep) {
    checks.migrations = {
      ok: true,
      detail: { missing, missingCount: missing.length, releaseFiles: 16 },
    };
  }
  return { ok: true, status: "ready", service: "telnyx-voice-contact-center", checks };
}

function makeFetch({ overrides = {} } = {}) {
  const calls = [];
  const defaults = {
    [`${LIVE.relayUrl}/health`]: { status: 200, body: relayHealth() },
    [`${LIVE.siteUrl}/health`]: { status: 200, body: siteHealth() },
    [`${LIVE.siteUrl}/health/readiness`]: { status: 200, body: readiness(false) },
    [`${LIVE.siteUrl}/health/readiness?deep=1`]: { status: 200, body: readiness(true) },
    [`${LIVE.siteUrl}/health/liveness`]: {
      status: 200,
      body: { ok: true, status: "alive", service: "telnyx-voice-contact-center" },
    },
    [`${LIVE.siteUrl}/api/state`]: {
      status: 401,
      body: { error: "Operator login required." },
      headers: { "x-cc-page-version": "testbuild-1" },
    },
    [`${LIVE.siteUrl}/`]: {
      status: 200,
      body: '<!doctype html><html><head><meta name="x-cc-page-version" content="testbuild-1"><script src="/_next/static/chunks/app-test.js"></script></head><body></body></html>',
    },
    [`${LIVE.siteUrl}/_next/static/chunks/app-test.js`]: {
      status: 200,
      body: 'console.log("cc-page-version:testbuild-1");',
    },
    [`${LIVE.siteUrl}/__login`]: { status: 404, body: "Not found." },
    [`${LIVE.siteUrl}/api/auth/bootstrap`]: {
      status: 200,
      body: { ok: true, needs_first_admin: true, lines: [] },
    },
  };
  async function fetchImpl(url, init) {
    calls.push({ url, init });
    const entry = Object.prototype.hasOwnProperty.call(overrides, url)
      ? overrides[url]
      : defaults[url];
    if (!entry) throw new Error(`unexpected URL ${url}`);
    if (entry.error) throw new Error(entry.error);
    return reply(entry.status ?? 200, entry.body, entry.headers);
  }
  return { fetchImpl, calls };
}

const DEFAULT_IMPORT_ROW = {
  id: "chg_import_1",
  kind: "import",
  created_at: "2026-12-25T00:00:00.000Z",
  state: "done",
  count: 42,
  hash: "a".repeat(64),
  error: null,
  finished_at: "2026-12-25T00:00:16.000Z",
};

function sqlReply(rows) {
  return JSON.stringify({ success: true, results: [{ results: rows, meta: { changes: 0 } }] });
}

function revisionTable(name) {
  const active = name === LIVE.relayName ? RELAY_ACTIVE : SITE_ACTIVE;
  const older = name === LIVE.relayName ? RELAY_OLD : "dddd44444444";
  return [
    "REVISION ID   STATUS      CREATED",
    `* ${active}  deploy_ok   2026-12-25 00:00 UTC`,
    `  ${older}  deploy_ok   2026-12-24 00:00 UTC`,
  ].join("\n");
}

function actorsTable(rows = null) {
  const list =
    rows ??
    [
      ["AudioRelay", "cc-audio-relay"],
      ["CenterActor", "cc-audio-relay"],
      ["SenderActor", "cc-audio-relay"],
    ];
  return [
    "ACTOR TYPE     FUNCTIONS",
    ...list.map(([type, owner]) => `${type}    ${owner}`),
  ].join("\n");
}

function makeCli(options = {}) {
  const calls = [];
  const cfg = {
    importRows: [DEFAULT_IMPORT_ROW],
    cleanupRows: [{ n: 0 }],
    ...options,
  };
  async function cli(args) {
    calls.push(args);
    if (cfg.handler) {
      const custom = await cfg.handler(args);
      if (custom !== undefined) return custom;
    }
    if (args[0] === "revisions" && args[1] === "list") {
      if (args[2] === LIVE.relayName) {
        if (cfg.relayRevisionsResult) return cfg.relayRevisionsResult;
        return { status: 0, stdout: cfg.relayRevisions ?? revisionTable(LIVE.relayName) };
      }
      if (args[2] === LIVE.siteName) {
        if (cfg.siteRevisionsResult) return cfg.siteRevisionsResult;
        return { status: 0, stdout: cfg.siteRevisions ?? revisionTable(LIVE.siteName) };
      }
      return { status: 1, stderr: `unknown function ${args[2]}` };
    }
    if (args[0] === "actors" && args[1] === "list") {
      if (cfg.actorsResult) return cfg.actorsResult;
      return { status: 0, stdout: cfg.actors ?? actorsTable() };
    }
    if (args[0] === "storage" && args[1] === "sqldb" && args[2] === "execute") {
      if (cfg.storageResult) return cfg.storageResult;
      const index = args.indexOf("--command");
      const command = index >= 0 ? args[index + 1] : "";
      if (cfg.sql && Object.prototype.hasOwnProperty.call(cfg.sql, command)) {
        const value = cfg.sql[command];
        if (value && typeof value === "object" && !Array.isArray(value) && ("status" in value || "stdout" in value)) {
          return value;
        }
        return { status: 0, stdout: typeof value === "string" ? value : sqlReply(value) };
      }
      if (command === IMPORT_REQUEST_SQL) {
        return { status: 0, stdout: cfg.importStdout ?? sqlReply(cfg.importRows) };
      }
      if (command === CENTER_RECORDS_COUNT_SQL) {
        return { status: 0, stdout: cfg.cleanupStdout ?? sqlReply(cfg.cleanupRows) };
      }
      return { status: 1, stderr: "unexpected SQL command" };
    }
    return { status: 1, stderr: `unexpected command ${args.join(" ")}` };
  }
  return { cli, calls };
}

function assertReadOnly(fetchCalls, cliCalls) {
  for (const { init } of fetchCalls) {
    assert.equal(init.method, "GET", "every HTTP request is a GET");
    assert.equal(init.body, undefined, "no HTTP request carries a body");
  }
  for (const args of cliCalls) {
    if (args[0] === "revisions") {
      assert.deepEqual(args.slice(0, 2), ["revisions", "list"]);
    } else if (args[0] === "actors") {
      assert.deepEqual(args.slice(0, 2), ["actors", "list"]);
    } else if (args[0] === "storage") {
      assert.deepEqual(args.slice(0, 3), ["storage", "sqldb", "execute"]);
      assert.ok(args.includes("--remote"));
      assert.ok(!args.includes("--file"), "no SQL file is executed");
      assert.ok(!args.includes("--command-file"));
      const index = args.indexOf("--command");
      assert.ok(index >= 0, "uses a read-only command query");
      const command = String(args[index + 1] ?? "").trim();
      assert.match(command, /^SELECT\b/i, "only SELECT statements are sent");
      assert.doesNotMatch(command, /;\s*(insert|update|delete|drop|alter|create)\b/i);
      assert.doesNotMatch(command, /^\s*(INSERT|UPDATE|DELETE|DROP|ALTER|CREATE)\b/i);
    } else {
      assert.fail(`unexpected CLI call: ${args.join(" ")}`);
    }
  }
}

function codes(report) {
  return report.problems.map((problem) => problem.code);
}

function has(report, code) {
  return report.problems.some((problem) => problem.code === code);
}

function message(report, code) {
  return report.problems.find((problem) => problem.code === code)?.message ?? "";
}

// ---------- parsers and constants ----------

test("stage, workload, actor and switch constants match the release", () => {
  assert.deepEqual([...AFTER_STAGES], ["relay", "import", "site"]);
  assert.deepEqual([...REQUIRED_WORKLOADS], ["function", "center", "sender"]);
  assert.deepEqual([...REQUIRED_ACTORS], ["AudioRelay", "CenterActor", "SenderActor"]);
  assert.deepEqual({ ...EXPECTED_SWITCHES }, { personLogin: true, transfers: false, busyLines: false });
  assert.equal(explainMissing("CENTER_SECRET"), "CENTER_SECRET (the shared site-to-relay signing secret)");
  assert.equal(explainMissing("UNKNOWN_SETTING"), "UNKNOWN_SETTING");
});

test("rowsFromJson reads plain, columns, D1 and one-statement result shapes", () => {
  assert.deepEqual(rowsFromJson([{ n: 1 }]), [{ n: 1 }]);
  assert.deepEqual(rowsFromJson({ columns: ["n", "state"], rows: [[2, "done"]] }), [
    { n: 2, state: "done" },
  ]);
  assert.deepEqual(
    rowsFromJson({
      success: true,
      results: [{ results: [{ state: "done", count: 42 }], meta: { changes: 0 } }],
    }),
    [{ state: "done", count: 42 }],
  );
  assert.deepEqual(
    rowsFromJson({ result: [{ results: [{ n: 0 }], success: true }], success: true }),
    [{ n: 0 }],
  );
  assert.deepEqual(rowsFromJson({ result: { rows: [{ id: "x" }] } }), [{ id: "x" }]);
  assert.deepEqual(rowsFromJson({ values: [{ n: 3 }] }), [{ n: 3 }]);
  assert.deepEqual(rowsFromJson({ ok: true, rows: [] }), []);
  assert.deepEqual(rowsFromJson("not json"), []);
  assert.deepEqual(rowsFromJson(JSON.stringify([{ n: 5 }])), [{ n: 5 }]);
});

test("parseCliJson reads plain JSON, JSON after a notice and one JSON value per line", () => {
  assert.deepEqual(parseCliJson('{"a":1}'), { a: 1 });
  assert.deepEqual(parseCliJson('notice: done\n[{"n":2}]\n'), [{ n: 2 }]);
  assert.deepEqual(parseCliJson('{"a":1}\n{"a":2}\n'), [{ a: 1 }, { a: 2 }]);
  assert.equal(parseCliJson("plain table"), null);
  assert.equal(parseCliJson(""), null);
});

test("parseRevisions reads starred table, active column and JSON shapes", () => {
  const table = parseRevisions(
    [
      "REVISION ID   DEPLOY STATUS   CREATED",
      `* ${SITE_ACTIVE}  deploy_ok       2026-12-25`,
      "  123abcde      deploy_ok       2026-12-24",
    ].join("\n"),
  );
  assert.equal(table.rows.length, 2);
  assert.deepEqual(
    table.rows.map((row) => [row.id, row.active]),
    [
      [SITE_ACTIVE, true],
      ["123abcde", false],
    ],
  );

  const column = parseRevisions(
    [
      "REVISION ID   STATUS    ACTIVE",
      `${SITE_ACTIVE}  deploy_ok  active`,
      "123abcde      deploy_ok  inactive",
    ].join("\n"),
  );
  assert.deepEqual(column.rows.map((row) => row.active), [true, false]);

  const json = parseRevisions(
    JSON.stringify({
      revisions: [
        { revision_id: "abcdef123456", status: "deploy_ok", is_active: true },
        { revision_id: "123456abcdef", status: "deploy_ok", is_active: false },
      ],
    }),
  );
  assert.deepEqual(json.rows.map((row) => [row.id, row.active]), [
    ["abcdef123456", true],
    ["123456abcdef", false],
  ]);

  const plain = parseRevisions(JSON.stringify([{ id: "abcdef123456", current: true }]));
  assert.equal(plain.rows[0].active, true);
});

test("parseActors reads table and JSON shapes with function owners", () => {
  const table = parseActors(actorsTable());
  assert.deepEqual(
    table.rows.map((row) => [row.type, row.owner]),
    [
      ["AudioRelay", "cc-audio-relay"],
      ["CenterActor", "cc-audio-relay"],
      ["SenderActor", "cc-audio-relay"],
    ],
  );

  const json = parseActors(
    JSON.stringify({
      actors: [
        { actor: "AudioRelay", functions: ["cc-audio-relay"] },
        { type: "CenterActor", owner: LIVE.relayFuncId },
        { name: "SenderActor", function: LIVE.relayName },
      ],
    }),
  );
  assert.deepEqual(
    json.rows.map((row) => [row.type, row.owner]),
    [
      ["AudioRelay", "cc-audio-relay"],
      ["CenterActor", LIVE.relayFuncId],
      ["SenderActor", LIVE.relayName],
    ],
  );
  assert.deepEqual(parseActors("No actors found").rows, []);
});

test("runEdgeCli runs the CLI and reports a missing binary cleanly", (t) => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "check-live-cli-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const bin = path.join(dir, "fake-telnyx-edge");
  writeFileSync(bin, '#!/bin/sh\necho "$@"\n', { mode: 0o755 });
  const ok = runEdgeCli(["revisions", "list", LIVE.relayName], { bin, timeoutMs: 5000 });
  assert.equal(ok.ok, true);
  assert.match(ok.stdout, /revisions list cc-audio-relay/);
  const missing = runEdgeCli(["actors", "list"], { bin: path.join(dir, "absent") });
  assert.equal(missing.ok, false);
  assert.equal(missing.errorCode, "ENOENT");
});

// ---------- healthy stages ----------

test("--after relay passes with relay health, actors, active revision and old site up", async () => {
  const fetch = makeFetch({
    overrides: {
      [`${LIVE.siteUrl}/health`]: { status: 200, body: { ok: true, service: "telnyx-voice-contact-center" } },
    },
  });
  const cli = makeCli();
  const report = await checkLive({ after: "relay", fetchImpl: fetch.fetchImpl, cli: cli.cli });
  assert.equal(report.ok, true, report.lines.join("\n"));
  assert.match(report.lines[0], /^OK: after relay, every check passed\.$/);
  assert.ok(report.lines.some((line) => line.includes(`active revision ${RELAY_ACTIVE}`)));
  assert.ok(report.lines.some((line) => line.includes("old site is still serving")));
  assert.ok(report.lines.some((line) => line.includes("AudioRelay, CenterActor and SenderActor")));
  assert.deepEqual(
    fetch.calls.map((call) => call.url).sort(),
    [`${LIVE.relayUrl}/health`, `${LIVE.siteUrl}/health`].sort(),
  );
  assert.deepEqual(
    cli.calls.map((args) => args.join(" ")),
    [["revisions", "list", LIVE.relayName].join(" "), "actors list"],
  );
  assertReadOnly(fetch.calls, cli.calls);
});

test("--after import passes cumulatively with relay, done import row and empty center_records", async () => {
  const fetch = makeFetch();
  const cli = makeCli();
  const report = await checkLive({ after: "import", fetchImpl: fetch.fetchImpl, cli: cli.cli });
  assert.equal(report.ok, true, report.lines.join("\n"));
  assert.match(report.lines[0], /^OK: after import, every check passed\.$/);
  assert.ok(report.lines.some((line) => line.includes("Import: the latest import request is done (42 records")));
  assert.ok(!fetch.calls.some((call) => call.url.includes("/health/readiness")));
  assert.ok(!fetch.calls.some((call) => call.url === `${LIVE.siteUrl}/api/auth/bootstrap`));
  const sqlCalls = cli.calls.filter((args) => args[0] === "storage");
  assert.equal(sqlCalls.length, 2);
  assert.equal(sqlCalls[0][sqlCalls[0].indexOf("--command") + 1], IMPORT_REQUEST_SQL);
  assert.equal(sqlCalls[1][sqlCalls[1].indexOf("--command") + 1], CENTER_RECORDS_COUNT_SQL);
  assertReadOnly(fetch.calls, cli.calls);
});

test("--after site passes cumulatively with every site gate and no missing migrations", async () => {
  const fetch = makeFetch();
  const cli = makeCli();
  const report = await checkLive({
    after: "site",
    fetchImpl: fetch.fetchImpl,
    cli: cli.cli,
  });
  assert.equal(report.ok, true, report.lines.join("\n"));
  assert.match(report.lines[0], /^OK: after site, every check passed\.$/);
  assert.ok(report.lines.some((line) => line.includes("Site: active revision cccc33333333")));
  assert.ok(report.lines.some((line) => line.includes("release migrations present (missing 0)")));
  assert.ok(report.lines.some((line) => line.includes("/__login is 404")));
  const urls = fetch.calls.map((call) => call.url);
  for (const url of [
    `${LIVE.relayUrl}/health`,
    `${LIVE.siteUrl}/health`,
    `${LIVE.siteUrl}/health/readiness`,
    `${LIVE.siteUrl}/health/readiness?deep=1`,
    `${LIVE.siteUrl}/health/liveness`,
    `${LIVE.siteUrl}/api/state`,
    `${LIVE.siteUrl}/`,
    `${LIVE.siteUrl}/__login`,
    `${LIVE.siteUrl}/api/auth/bootstrap`,
  ]) {
    assert.ok(urls.includes(url), `checked ${url}`);
  }
  assert.equal(fetch.calls.every((call) => urls.includes(call.url)), true);
  assertReadOnly(fetch.calls, cli.calls);
});

// ---------- relay problems ----------

test("relay check explains missing settings per workload, copy flag, switches and calls", async () => {
  const missing = ["APP_PUBLIC_URL", "CC_RECORDING_BUCKET", "CENTER_SECRET"];
  const body = relayHealth({
    ok: false,
    missing: [...missing, "SOFTPHONE_RELAY_SECRET"].sort(),
    workloads: {
      function: { ok: false, missing: ["APP_PUBLIC_URL", "CENTER_SECRET"] },
      center: { ok: false, missing: ["CC_RECORDING_BUCKET"] },
      sender: { ok: true, missing: [] },
    },
    relay: { ok: false, missing: ["SOFTPHONE_RELAY_SECRET"] },
    copy: { ofLive: true },
    switches: { personLogin: false, transfers: false, busyLines: true },
    activeCalls: 2,
  });
  const fetch = makeFetch({ overrides: { [`${LIVE.relayUrl}/health`]: { status: 503, body } } });
  const cli = makeCli();
  const report = await checkLive({ after: "relay", fetchImpl: fetch.fetchImpl, cli: cli.cli });
  assert.equal(report.ok, false);
  assert.match(report.lines[0], /^NOT OK: after relay, \d+ problems found:$/);
  assert.ok(report.lines.every((line, index) => index === 0 || line.startsWith("- ")));
  assert.ok(has(report, "RELAY_HEALTH_STATUS"));
  assert.ok(has(report, "RELAY_NOT_READY"));
  assert.ok(has(report, "RELAY_WORKLOAD_FUNCTION_MISSING"));
  assert.ok(has(report, "RELAY_WORKLOAD_CENTER_MISSING"));
  assert.ok(has(report, "RELAY_SELF_NOT_READY"));
  assert.ok(has(report, "RELAY_ACTIVE_CALLS"));
  assert.ok(has(report, "RELAY_COPY_FLAG"));
  assert.ok(has(report, "RELAY_SWITCH_personLogin"));
  assert.ok(has(report, "RELAY_SWITCH_busyLines"));
  assert.equal(has(report, "RELAY_MISSING"), false, "known workload missing names are not repeated");
  assert.match(message(report, "RELAY_WORKLOAD_FUNCTION_MISSING"), /CENTER_SECRET \(the shared site-to-relay signing secret\)/);
  assert.match(message(report, "RELAY_WORKLOAD_CENTER_MISSING"), /CC_RECORDING_BUCKET/);
  assert.match(message(report, "RELAY_SELF_NOT_READY"), /SOFTPHONE_RELAY_SECRET/);
  assert.match(message(report, "RELAY_ACTIVE_CALLS"), /2 active calls/);
  assert.match(message(report, "RELAY_COPY_FLAG"), /test copy/);
  assert.match(message(report, "RELAY_SWITCH_personLogin"), /person sign-in off, but this release needs it on/);
  assert.match(message(report, "RELAY_SWITCH_busyLines"), /busy lines on, but this release needs it off/);
  assertReadOnly(fetch.calls, cli.calls);
});

test("relay check flags unreachable, bad JSON, unfinished workloads and stray missing names", async () => {
  const unreachable = makeFetch({
    overrides: { [`${LIVE.relayUrl}/health`]: { error: "connect ECONNREFUSED" } },
  });
  const first = await checkLive({
    after: "relay",
    fetchImpl: unreachable.fetchImpl,
    cli: makeCli().cli,
  });
  assert.ok(has(first, "RELAY_UNREACHABLE"));
  assert.match(message(first, "RELAY_UNREACHABLE"), /did not answer \/health: connect ECONNREFUSED/);

  const badJson = makeFetch({
    overrides: { [`${LIVE.relayUrl}/health`]: { status: 404, body: "not found" } },
  });
  const second = await checkLive({
    after: "relay",
    fetchImpl: badJson.fetchImpl,
    cli: makeCli().cli,
  });
  assert.ok(has(second, "RELAY_BAD_JSON"));
  assert.ok(has(second, "RELAY_HEALTH_STATUS"));

  const body = relayHealth({
    ok: false,
    missing: ["CC_PERSON_LOGIN", "SURPRISE_SETTING"],
    workloads: {
      function: { ok: true, missing: [] },
      center: { ok: true, missing: [] },
      sender: { ok: false, missing: [], error: "actor_health_missing" },
    },
  });
  const partial = makeFetch({
    overrides: { [`${LIVE.relayUrl}/health`]: { status: 503, body } },
  });
  const third = await checkLive({
    after: "relay",
    fetchImpl: partial.fetchImpl,
    cli: makeCli().cli,
  });
  assert.ok(has(third, "RELAY_WORKLOAD_SENDER_NOT_READY"));
  assert.match(message(third, "RELAY_WORKLOAD_SENDER_NOT_READY"), /actor_health_missing/);
  assert.ok(has(third, "RELAY_MISSING"));
  assert.match(message(third, "RELAY_MISSING"), /CC_PERSON_LOGIN/);
  assert.match(message(third, "RELAY_MISSING"), /SURPRISE_SETTING/);

  const noWorkloads = makeFetch({
    overrides: {
      [`${LIVE.relayUrl}/health`]: {
        status: 200,
        body: { ...relayHealth(), workloads: undefined },
      },
    },
  });
  const fourth = await checkLive({
    after: "relay",
    fetchImpl: noWorkloads.fetchImpl,
    cli: makeCli().cli,
  });
  assert.ok(has(fourth, "RELAY_WORKLOADS_MISSING"));
  for (const name of REQUIRED_WORKLOADS) {
    assert.ok(has(fourth, `RELAY_WORKLOAD_${name.toUpperCase()}_ABSENT`));
  }

  const unreadableCalls = makeFetch({
    overrides: {
      [`${LIVE.relayUrl}/health`]: { status: 200, body: relayHealth({ activeCalls: "many" }) },
    },
  });
  const fifth = await checkLive({
    after: "relay",
    fetchImpl: unreadableCalls.fetchImpl,
    cli: makeCli().cli,
  });
  assert.ok(has(fifth, "RELAY_ACTIVE_CALLS_UNREADABLE"));
});

test("relay check reports CLI revision and actor failures, wrong owners and missing types", async () => {
  const fetch = makeFetch();
  const revisionsFail = await checkLive({
    after: "relay",
    fetchImpl: fetch.fetchImpl,
    cli: makeCli({ relayRevisionsResult: { status: 1, stderr: "denied" } }).cli,
  });
  assert.ok(has(revisionsFail, "RELAY_REVISIONS_CLI"));
  assert.match(message(revisionsFail, "RELAY_REVISIONS_CLI"), /the Telnyx CLI exited 1/);

  const noActive = await checkLive({
    after: "relay",
    fetchImpl: fetch.fetchImpl,
    cli: makeCli({
      relayRevisions: "REVISION ID  STATUS\n123abcde   deploy_failed  2026-12-25",
    }).cli,
  });
  assert.ok(has(noActive, "RELAY_NO_ACTIVE_REVISION"));

  const noRows = await checkLive({
    after: "relay",
    fetchImpl: fetch.fetchImpl,
    cli: makeCli({ relayRevisions: "" }).cli,
  });
  assert.match(message(noRows, "RELAY_NO_ACTIVE_REVISION"), /listed no relay revisions/);

  const actorsFail = await checkLive({
    after: "relay",
    fetchImpl: fetch.fetchImpl,
    cli: makeCli({ actorsResult: { status: 2, stderr: "nope" } }).cli,
  });
  assert.ok(has(actorsFail, "ACTORS_CLI"));

  const wrongOwner = await checkLive({
    after: "relay",
    fetchImpl: fetch.fetchImpl,
    cli: makeCli({
      actors: actorsTable([
        ["AudioRelay", "cc-audio-relay"],
        ["CenterActor", "other-function-id"],
      ]),
    }).cli,
  });
  assert.ok(has(wrongOwner, "ACTOR_CenterActor_OWNER"));
  assert.match(message(wrongOwner, "ACTOR_CenterActor_OWNER"), /owned by other-function-id/);
  assert.ok(has(wrongOwner, "ACTOR_SenderActor_MISSING"));
  assert.equal(has(wrongOwner, "ACTOR_AudioRelay_OWNER"), false);

  const byId = await checkLive({
    after: "relay",
    fetchImpl: fetch.fetchImpl,
    cli: makeCli({
      actors: JSON.stringify({
        actors: REQUIRED_ACTORS.map((type) => ({ type, function_id: LIVE.relayFuncId })),
      }),
    }).cli,
  });
  assert.equal(byId.ok, true, byId.lines.join("\n"));
});

test("old site health is only required before the site ships", async () => {
  const oldDown = makeFetch({
    overrides: { [`${LIVE.siteUrl}/health`]: { status: 500, body: { ok: false } } },
  });
  const relay = await checkLive({
    after: "relay",
    fetchImpl: oldDown.fetchImpl,
    cli: makeCli().cli,
  });
  assert.ok(has(relay, "OLD_SITE_STATUS"));

  const importStage = await checkLive({
    after: "import",
    fetchImpl: oldDown.fetchImpl,
    cli: makeCli().cli,
  });
  assert.ok(has(importStage, "OLD_SITE_STATUS"));
  assert.equal(has(importStage, "SITE_HEALTH_STATUS"), false);
});

// ---------- import problems ----------

async function importReport(rowOrOptions = {}) {
  const options = rowOrOptions;
  const fetch = makeFetch();
  const cli = makeCli({
    importRows: options.rows ?? (options.noRow ? [] : [options.row ?? DEFAULT_IMPORT_ROW]),
    cleanupRows: options.cleanupRows ?? [{ n: 0 }],
    ...(options.cli ?? {}),
  });
  const report = await checkLive({ after: "import", fetchImpl: fetch.fetchImpl, cli: cli.cli });
  return { report, fetch, cli };
}

test("import check reports missing, open and failed rows in plain words", async () => {
  const missing = await importReport({ noRow: true });
  assert.ok(has(missing.report, "IMPORT_ROW_MISSING"));
  assert.match(message(missing.report, "IMPORT_ROW_MISSING"), /Run the import request step first/);

  const open = await importReport({ row: { ...DEFAULT_IMPORT_ROW, state: "open", count: null, hash: null } });
  assert.ok(has(open.report, "IMPORT_OPEN"));
  assert.match(message(open.report, "IMPORT_OPEN"), /still open.*15 seconds/);

  const failed = await importReport({
    row: { ...DEFAULT_IMPORT_ROW, state: "failed", error: "LIVE_CALLS_PRESENT: call:abc" },
  });
  assert.ok(has(failed.report, "IMPORT_FAILED"));
  assert.match(message(failed.report, "IMPORT_FAILED"), /LIVE_CALLS_PRESENT: call:abc/);
  assert.match(message(failed.report, "IMPORT_FAILED"), /fresh import request/);

  const failedBlank = await importReport({
    row: { ...DEFAULT_IMPORT_ROW, state: "failed", error: "  " },
  });
  assert.ok(has(failedBlank.report, "IMPORT_FAILED"));
  assert.match(message(failedBlank.report, "IMPORT_FAILED"), /without a recorded reason/);

  const strange = await importReport({ row: { ...DEFAULT_IMPORT_ROW, state: "running" } });
  assert.ok(has(strange.report, "IMPORT_STATE"));
  assert.match(message(strange.report, "IMPORT_STATE"), /"running", not done/);
});

test("import check validates done rows, hash and count, and the cleanup step", async () => {
  const badDone = await importReport({
    row: {
      ...DEFAULT_IMPORT_ROW,
      error: "partial failure",
      count: "many",
      hash: null,
    },
  });
  assert.ok(has(badDone.report, "IMPORT_ERROR"));
  assert.ok(has(badDone.report, "IMPORT_COUNT"));
  assert.ok(has(badDone.report, "IMPORT_HASH"));
  assert.match(message(badDone.report, "IMPORT_ERROR"), /partial failure/);

  const rowsLeft = await importReport({
    row: DEFAULT_IMPORT_ROW,
    cleanupRows: [{ n: 5 }],
  });
  assert.ok(has(rowsLeft.report, "CLEANUP_ROWS_LEFT"));
  assert.match(message(rowsLeft.report, "CLEANUP_ROWS_LEFT"), /5 rows/);
  assert.match(message(rowsLeft.report, "CLEANUP_ROWS_LEFT"), /Run the printed cleanup command/);
  const cleanupSql = rowsLeft.cli.calls
    .filter((args) => args[0] === "storage")
    .map((args) => args[args.indexOf("--command") + 1]);
  assert.deepEqual(cleanupSql, [IMPORT_REQUEST_SQL, CENTER_RECORDS_COUNT_SQL]);
  assertReadOnly(rowsLeft.fetch.calls, rowsLeft.cli.calls);

  const noCount = await importReport({ row: DEFAULT_IMPORT_ROW, cleanupRows: [] });
  assert.ok(has(noCount.report, "CLEANUP_COUNT_UNREADABLE"));

  const badCount = await importReport({
    row: DEFAULT_IMPORT_ROW,
    cleanupRows: [{ n: "lots" }],
  });
  assert.ok(has(badCount.report, "CLEANUP_COUNT_UNREADABLE"));

  const stringCount = await importReport({
    rows: [{ ...DEFAULT_IMPORT_ROW, count: "42" }],
    cleanupRows: [{ n: "0" }],
  });
  assert.equal(stringCount.report.ok, true, stringCount.report.lines.join("\n"));
  assert.ok(stringCount.report.lines.some((line) => line.includes("(42 records")));

  const zeroRecords = await importReport({
    row: { ...DEFAULT_IMPORT_ROW, count: 0, hash: "b".repeat(64) },
  });
  assert.equal(zeroRecords.report.ok, true, zeroRecords.report.lines.join("\n"));
  assert.ok(zeroRecords.report.lines.some((line) => line.includes("(0 records")));
});

test("import check reports CLI and JSON failures on the read queries", async () => {
  const cliFail = await importReport({ cli: { storageResult: { status: 1, stderr: "no" } } });
  assert.ok(has(cliFail.report, "IMPORT_QUERY_CLI"));
  assert.match(message(cliFail.report, "IMPORT_QUERY_CLI"), /read the latest import request/);

  const badJson = await importReport({ cli: { importStdout: "not json" } });
  assert.ok(has(badJson.report, "IMPORT_QUERY_JSON"));

  const jsonError = await importReport({
    cli: { importStdout: JSON.stringify({ ok: false, error: "no such table: changeover_requests" }) },
  });
  assert.ok(has(jsonError.report, "IMPORT_QUERY_JSON"));
  assert.match(message(jsonError.report, "IMPORT_QUERY_JSON"), /no such table: changeover_requests/);

  const cleanupFail = await importReport({
    rows: [DEFAULT_IMPORT_ROW],
    cli: {
      sql: {
        [CENTER_RECORDS_COUNT_SQL]: { status: 1, stderr: "no" },
      },
    },
  });
  assert.ok(has(cleanupFail.report, "CLEANUP_QUERY_CLI"));
});

// ---------- site problems ----------

async function siteReport({ overrides = {}, cli = {}, healthOverrides = {} } = {}) {
  const fetch = makeFetch({ overrides });
  const fakeCli = makeCli(cli);
  const report = await checkLive({
    after: "site",
    fetchImpl: fetch.fetchImpl,
    cli: fakeCli.cli,
  });
  return { report, fetch, cli: fakeCli };
}

test("site check reports health config, missing names, copy flag, switch problems and mismatch", async () => {
  const bad = siteHealth({
    ok: false,
    missing: ["CC_SESSION_SECRET", "CENTER_SECRET"],
    switches: { personLogin: false, transfers: true, busyLines: false },
    copy: { ofLive: true },
  });
  const { report } = await siteReport({
    overrides: { [`${LIVE.siteUrl}/health`]: { status: 503, body: bad } },
  });
  assert.ok(has(report, "SITE_HEALTH_STATUS"));
  assert.ok(has(report, "SITE_CONFIG_NOT_OK"));
  assert.match(message(report, "SITE_CONFIG_NOT_OK"), /CC_SESSION_SECRET \(the person sign-in signing secret\)/);
  assert.match(message(report, "SITE_CONFIG_NOT_OK"), /CENTER_SECRET/);
  assert.ok(has(report, "SITE_COPY_FLAG"));
  assert.ok(has(report, "SITE_SWITCH_personLogin"));
  assert.ok(has(report, "SITE_SWITCH_transfers"));
  assert.ok(has(report, "SWITCH_MISMATCH_personLogin"));
  assert.ok(has(report, "SWITCH_MISMATCH_transfers"));
  assert.match(message(report, "SWITCH_MISMATCH_personLogin"), /site off, relay on/);

  const notOk = await siteReport({
    overrides: {
      [`${LIVE.siteUrl}/health`]: {
        status: 200,
        body: { ok: false, service: "x", config: siteHealth().config },
      },
    },
  });
  assert.ok(has(notOk.report, "SITE_NOT_READY"));

  const missingWhileOk = await siteReport({
    overrides: {
      [`${LIVE.siteUrl}/health`]: {
        status: 200,
        body: siteHealth({ missing: ["TELNYX_PUBLIC_KEY"] }),
      },
    },
  });
  assert.ok(has(missingWhileOk.report, "SITE_CONFIG_MISSING_NAMES"));
  assert.match(message(missingWhileOk.report, "SITE_CONFIG_MISSING_NAMES"), /TELNYX_PUBLIC_KEY/);

  const noConfig = await siteReport({
    overrides: {
      [`${LIVE.siteUrl}/health`]: { status: 200, body: { ok: true, service: "x" } },
    },
  });
  assert.ok(has(noConfig.report, "SITE_CONFIG_MISSING"));

  const badSwitch = await siteReport({
    overrides: {
      [`${LIVE.siteUrl}/health`]: {
        status: 200,
        body: siteHealth({ switches: { personLogin: true, transfers: false } }),
      },
    },
  });
  assert.ok(has(badSwitch.report, "SITE_SWITCH_MISSING_busyLines"));
  assert.match(message(badSwitch.report, "SITE_SWITCH_MISSING_busyLines"), /did not report the busy lines switch/);

  const unreachable = await siteReport({
    overrides: { [`${LIVE.siteUrl}/health`]: { error: "ETIMEDOUT" } },
  });
  assert.ok(has(unreachable.report, "SITE_UNREACHABLE"));

  const badJson = await siteReport({
    overrides: { [`${LIVE.siteUrl}/health`]: { status: 200, body: "hello" } },
  });
  assert.ok(has(badJson.report, "SITE_BAD_JSON"));
});

test("site check reports shallow and deep readiness, storage, migrations and config", async () => {
  const shallow = await siteReport({
    overrides: {
      [`${LIVE.siteUrl}/health/readiness`]: {
        status: 503,
        body: {
          ok: false,
          status: "not_ready",
          checks: {
            storage: { ok: false },
            storage_writable: { ok: true },
            migrations: { ok: false },
            config: { ok: true },
          },
        },
      },
    },
  });
  assert.ok(has(shallow.report, "SITE_NOT_READY"));
  assert.match(message(shallow.report, "SITE_NOT_READY"), /failed checks: storage, migrations/);

  const deepBad = readiness(true);
  deepBad.ok = false;
  deepBad.status = "not_ready";
  deepBad.checks.storage = {
    ok: true,
    detail: { kind: "memory", writable: false },
  };
  deepBad.checks.migrations = {
    ok: false,
    detail: { missing: ["013_center_store.sql"] },
  };
  deepBad.checks.config = { ok: true, detail: { mode: "demo" } };
  const deep = await siteReport({
    overrides: { [`${LIVE.siteUrl}/health/readiness?deep=1`]: { status: 503, body: deepBad } },
  });
  assert.ok(has(deep.report, "SITE_DEEP_NOT_READY"));
  assert.ok(has(deep.report, "SITE_STORAGE_KIND"));
  assert.match(message(deep.report, "SITE_STORAGE_KIND"), /is memory, not edge-sqldb/);
  assert.ok(has(deep.report, "SITE_STORAGE_NOT_WRITABLE"));
  assert.ok(has(deep.report, "SITE_MIGRATIONS_NOT_OK"));
  assert.match(message(deep.report, "SITE_MIGRATIONS_NOT_OK"), /013_center_store\.sql/);
  assert.ok(has(deep.report, "SITE_CONFIG_MODE"));
  assert.ok(has(deep.report, "SITE_CONFIG_SIGNATURE"));

  const storageFailed = readiness(true);
  storageFailed.ok = false;
  storageFailed.status = "not_ready";
  storageFailed.checks.storage = {
    ok: false,
    detail: { kind: "edge-sqldb", reason: "storage_not_durable" },
  };
  const storageReport = await siteReport({
    overrides: { [`${LIVE.siteUrl}/health/readiness?deep=1`]: { status: 503, body: storageFailed } },
  });
  assert.ok(has(storageReport.report, "SITE_STORAGE_NOT_READY"));
  assert.match(message(storageReport.report, "SITE_STORAGE_NOT_READY"), /storage_not_durable/);

  const missingFile = await siteReport({
    overrides: {
      [`${LIVE.siteUrl}/health/readiness?deep=1`]: {
        status: 200,
        body: readiness(true, ["016_recording.sql"]),
      },
    },
  });
  assert.ok(has(missingFile.report, "SITE_MIGRATIONS_MISSING"));
  assert.match(message(missingFile.report, "SITE_MIGRATIONS_MISSING"), /016_recording\.sql/);

  const missingList = readiness(true);
  missingList.checks.migrations = { ok: true, detail: {} };
  const missingListReport = await siteReport({
    overrides: {
      [`${LIVE.siteUrl}/health/readiness?deep=1`]: { status: 200, body: missingList },
    },
  });
  assert.ok(has(missingListReport.report, "SITE_MIGRATIONS_MISSING"));

  const noChecks = await siteReport({
    overrides: {
      [`${LIVE.siteUrl}/health/readiness?deep=1`]: {
        status: 200,
        body: { ok: true, status: "ready", checks: {} },
      },
    },
  });
  assert.ok(has(noChecks.report, "SITE_STORAGE_MISSING"));
  assert.ok(has(noChecks.report, "SITE_MIGRATIONS_MISSING"));
  assert.ok(has(noChecks.report, "SITE_CONFIG_CHECK_MISSING"));

  const configFailed = readiness(true);
  configFailed.ok = false;
  configFailed.status = "not_ready";
  configFailed.checks.config = { ok: false, detail: { reason: "public_key_missing" } };
  const configReport = await siteReport({
    overrides: { [`${LIVE.siteUrl}/health/readiness?deep=1`]: { status: 503, body: configFailed } },
  });
  assert.ok(has(configReport.report, "SITE_CONFIG_CHECK_FAILED"));
  assert.match(message(configReport.report, "SITE_CONFIG_CHECK_FAILED"), /public_key_missing/);

});

test("site check reports liveness, sign-in gate, first-admin check and site revision", async () => {
  const liveness = await siteReport({
    overrides: { [`${LIVE.siteUrl}/health/liveness`]: { status: 503, body: { ok: false } } },
  });
  assert.ok(has(liveness.report, "SITE_LIVENESS_STATUS"));

  const stateOpen = await siteReport({
    overrides: { [`${LIVE.siteUrl}/api/state`]: { status: 200, body: { ok: true } } },
  });
  assert.ok(has(stateOpen.report, "SITE_STATE_STATUS"));
  assert.match(message(stateOpen.report, "SITE_STATE_STATUS"), /answered HTTP 200, not 401/);

  const homeBad = await siteReport({
    overrides: { [`${LIVE.siteUrl}/`]: { status: 404, body: "missing" } },
  });
  assert.ok(has(homeBad.report, "SITE_HOME_STATUS"));

  const noVersion = await siteReport({
    overrides: {
      [`${LIVE.siteUrl}/health`]: { status: 200, body: { ...siteHealth(), pageVersion: "" } },
    },
  });
  assert.ok(has(noVersion.report, "SITE_VERSION_MISSING"));

  const devVersion = await siteReport({
    overrides: {
      [`${LIVE.siteUrl}/health`]: { status: 200, body: { ...siteHealth(), pageVersion: "dev" } },
      [`${LIVE.siteUrl}/`]: {
        status: 200,
        body: '<meta name="x-cc-page-version" content="dev">',
      },
    },
  });
  assert.ok(has(devVersion.report, "SITE_VERSION_DEV"));

  const noMeta = await siteReport({
    overrides: {
      [`${LIVE.siteUrl}/`]: { status: 200, body: "<!doctype html><html><head></head></html>" },
    },
  });
  assert.ok(has(noMeta.report, "SITE_PAGE_VERSION_MISSING"));

  const mismatch = await siteReport({
    overrides: {
      [`${LIVE.siteUrl}/`]: {
        status: 200,
        body: '<meta name="x-cc-page-version" content="older-build">',
      },
    },
  });
  assert.ok(has(mismatch.report, "SITE_PAGE_VERSION_MISMATCH"));
  assert.match(message(mismatch.report, "SITE_PAGE_VERSION_MISMATCH"), /older-build/);

  const legacyOpen = await siteReport({
    overrides: { [`${LIVE.siteUrl}/__login`]: { status: 200, body: "<form>" } },
  });
  assert.ok(has(legacyOpen.report, "SITE_LEGACY_LOGIN_STATUS"));
  assert.match(message(legacyOpen.report, "SITE_LEGACY_LOGIN_STATUS"), /old shared-password page/);

  const bootstrapBad = await siteReport({
    overrides: { [`${LIVE.siteUrl}/api/auth/bootstrap`]: { status: 500, body: { ok: false } } },
  });
  assert.ok(has(bootstrapBad.report, "SITE_BOOTSTRAP_STATUS"));

  const bootstrapText = await siteReport({
    overrides: { [`${LIVE.siteUrl}/api/auth/bootstrap`]: { status: 200, body: "oops" } },
  });
  assert.ok(has(bootstrapText.report, "SITE_BOOTSTRAP_BAD_JSON"));

  const bootstrapNotOk = await siteReport({
    overrides: {
      [`${LIVE.siteUrl}/api/auth/bootstrap`]: {
        status: 200,
        body: { ok: false, needs_first_admin: false },
      },
    },
  });
  assert.ok(has(bootstrapNotOk.report, "SITE_BOOTSTRAP_NOT_OK"));

  const siteRevision = await siteReport({
    cli: { siteRevisions: "REVISION ID  STATUS\n123abcde  deploy_failed  2026-12-25" },
  });
  assert.ok(has(siteRevision.report, "SITE_NO_ACTIVE_REVISION"));

  const siteRevisionCli = await siteReport({
    cli: { siteRevisionsResult: { status: 1, stderr: "nope" } },
  });
  assert.ok(has(siteRevisionCli.report, "SITE_REVISIONS_CLI"));
});

test("site check compares page meta and shipped script versions with /api/state and gives the way back", async () => {
  const wayBack = (report, code) => {
    const text = message(report, code);
    assert.match(text, /pack-site\.sh/);
    assert.match(text, /build-version\.txt/);
    assert.match(text, /dev/);
  };

  const stateMissing = await siteReport({
    overrides: {
      [`${LIVE.siteUrl}/api/state`]: { status: 401, body: { error: "Operator login required." } },
    },
  });
  assert.ok(has(stateMissing.report, "SITE_STATE_VERSION_MISSING"));
  wayBack(stateMissing.report, "SITE_STATE_VERSION_MISSING");

  const stateOld = await siteReport({
    overrides: {
      [`${LIVE.siteUrl}/api/state`]: {
        status: 401,
        body: { error: "Operator login required." },
        headers: { "x-cc-page-version": "newer-build" },
      },
    },
  });
  assert.ok(has(stateOld.report, "SITE_PAGE_VERSION_MISMATCH"));
  assert.ok(has(stateOld.report, "SITE_SCRIPT_VERSION_MISMATCH"));
  wayBack(stateOld.report, "SITE_PAGE_VERSION_MISMATCH");
  wayBack(stateOld.report, "SITE_SCRIPT_VERSION_MISMATCH");
  assert.match(message(stateOld.report, "SITE_SCRIPT_VERSION_MISMATCH"), /testbuild-1/);
  assert.match(message(stateOld.report, "SITE_SCRIPT_VERSION_MISMATCH"), /newer-build/);

  const scriptMissing = await siteReport({
    overrides: {
      [`${LIVE.siteUrl}/_next/static/chunks/app-test.js`]: {
        status: 200,
        body: "console.log('no version mark here');",
      },
    },
  });
  assert.ok(has(scriptMissing.report, "SITE_SCRIPT_VERSION_MISSING"));
  wayBack(scriptMissing.report, "SITE_SCRIPT_VERSION_MISSING");

  const scriptOld = await siteReport({
    overrides: {
      [`${LIVE.siteUrl}/_next/static/chunks/app-test.js`]: {
        status: 200,
        body: 'console.log("cc-page-version:older-build");',
      },
    },
  });
  assert.ok(has(scriptOld.report, "SITE_SCRIPT_VERSION_MISMATCH"));
  assert.match(message(scriptOld.report, "SITE_SCRIPT_VERSION_MISMATCH"), /older-build/);
  wayBack(scriptOld.report, "SITE_SCRIPT_VERSION_MISMATCH");

  const scriptConflict = await siteReport({
    overrides: {
      [`${LIVE.siteUrl}/`]: {
        status: 200,
        body: '<meta name="x-cc-page-version" content="testbuild-1"><script src="/_next/static/chunks/app-a.js"></script><script src="/_next/static/chunks/app-b.js"></script>',
      },
      [`${LIVE.siteUrl}/_next/static/chunks/app-a.js`]: {
        status: 200,
        body: 'cc-page-version:testbuild-1',
      },
      [`${LIVE.siteUrl}/_next/static/chunks/app-b.js`]: {
        status: 200,
        body: 'cc-page-version:other-build',
      },
    },
  });
  assert.ok(has(scriptConflict.report, "SITE_SCRIPT_VERSION_MISMATCH"));
  assert.match(message(scriptConflict.report, "SITE_SCRIPT_VERSION_MISMATCH"), /other-build/);
  wayBack(scriptConflict.report, "SITE_SCRIPT_VERSION_MISMATCH");

  const healthy = await siteReport();
  assert.equal(healthy.report.ok, true, healthy.report.lines.join("\n"));
});

test("site stage does not ask for the old site health check", async () => {
  const { report } = await siteReport({
    overrides: { [`${LIVE.siteUrl}/health`]: { status: 500, body: { ok: false } } },
  });
  assert.ok(has(report, "SITE_HEALTH_STATUS"));
  assert.equal(has(report, "OLD_SITE_STATUS"), false);
  assert.ok(has(report, "SITE_CONFIG_MISSING"));
});

// ---------- secrets, read-only and command line ----------

test("check output never prints environment secrets and only makes read-only calls", async () => {
  const names = [
    "CENTER_SECRET",
    "CC_SESSION_SECRET",
    "SOFTPHONE_RELAY_SECRET",
    "TELNYX_API_KEY",
    "TELNYX_PUBLIC_KEY",
    "CC_OPERATOR_PASSWORD",
  ];
  const sentinel = "SENTINEL_SECRET_VALUE_1234567890";
  const saved = Object.fromEntries(names.map((name) => [name, process.env[name]]));
  try {
    for (const name of names) process.env[name] = sentinel;
    const fetch = makeFetch();
    const cli = makeCli();
    const report = await checkLive({
      after: "site",
      fetchImpl: fetch.fetchImpl,
      cli: cli.cli,
    });
    assert.equal(report.ok, true, report.lines.join("\n"));
    assert.equal(report.lines.join("\n").includes(sentinel), false);
    assertReadOnly(fetch.calls, cli.calls);
  } finally {
    for (const name of names) {
      if (saved[name] === undefined) delete process.env[name];
      else process.env[name] = saved[name];
    }
  }
});

test("check-live CLI exits 2 for a missing or invalid --after and 0 for --help", () => {
  const script = path.join("golive", "check-live.mjs");
  const missing = spawnSync(process.execPath, [script], { encoding: "utf8" });
  assert.equal(missing.status, 2);
  assert.match(missing.stderr, /^NOT OK: --after is required/);

  const invalid = spawnSync(process.execPath, [script, "--after", "everything"], {
    encoding: "utf8",
  });
  assert.equal(invalid.status, 2);
  assert.match(invalid.stderr, /^NOT OK: --after must be relay, import or site/);

  const unknown = spawnSync(process.execPath, [script, "--after", "relay", "--bogus"], {
    encoding: "utf8",
  });
  assert.equal(unknown.status, 2);
  assert.match(unknown.stderr, /Unknown argument: --bogus/);

  const help = spawnSync(process.execPath, [script, "--help"], { encoding: "utf8" });
  assert.equal(help.status, 0);
  assert.match(help.stdout, /Read-only check of the live release/);
  assert.match(help.stdout, /--after relay/);
  assert.match(help.stdout, /--after import/);
  assert.match(help.stdout, /--after site/);
});

test("checkLive rejects an invalid stage", async () => {
  await assert.rejects(
    () => checkLive({ after: "nope", fetchImpl: async () => reply(200, {}), cli: async () => ({}) }),
    /--after must be relay, import or site/,
  );
});

test("the check-live source uses no secret and performs no write command", () => {
  const source = readFileSync("golive/check-live.mjs", "utf8");
  assert.doesNotMatch(source, /process\.env\.[A-Z_]*(SECRET|PASSWORD|API_KEY|PUBLIC_KEY)/);
  assert.doesNotMatch(source, /readFileSync\([^)]*\.env/);
  assert.equal(source.includes("--file"), false);
  assert.equal(source.includes('method: "POST"'), false);
  assert.equal(source.includes('method: "GET"'), true);
  assert.equal(source.includes("globalThis.fetch"), true);
  const envNames = [...source.matchAll(/process\.env\.([A-Z0-9_]+)/g)].map((match) => match[1]);
  assert.deepEqual([...new Set(envNames)], ["EDGE"]);
});
