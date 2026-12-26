import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const copy = require("./copy.cjs");

const NOW = Date.parse("2026-12-25T12:00:00Z");
const OPEN_GATE = {
  open: true,
  expiry: new Date(NOW + 60 * 60 * 1000).toISOString(),
  approvedNumbers: [...copy.COPY_ALLOWED_NUMBERS],
};

function tempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "softphone-copy-test-"));
}

test("copy targets are fixed and refuse live or other addresses", () => {
  const ok = copy.assertCopyTargets({
    siteUrl: "https://contact-center-staging.example.com/",
    relayUrl: "https://audio-relay-staging.example.com",
    env: {},
    allowLoopback: false,
  });
  assert.equal(ok.siteUrl, copy.COPY_SITE_URL);
  assert.equal(ok.relayUrl, copy.COPY_RELAY_URL);

  for (const bad of [
    { siteUrl: copy.LIVE_SITE_URL, relayUrl: copy.COPY_RELAY_URL },
    { siteUrl: copy.COPY_SITE_URL, relayUrl: copy.LIVE_RELAY_URL },
    { siteUrl: "https://example.com", relayUrl: copy.COPY_RELAY_URL },
    { siteUrl: copy.COPY_SITE_URL, relayUrl: "https://example.com" },
  ]) {
    assert.throws(() => copy.assertCopyTargets({ ...bad, env: {}, allowLoopback: false }), /REFUSED/);
  }
  // Live is refused even when loopback is allowed.
  assert.throws(
    () => copy.assertCopyTargets({ siteUrl: copy.LIVE_SITE_URL, relayUrl: copy.COPY_RELAY_URL, env: { SOFTPHONE_LOCAL: "1" }, allowLoopback: true }),
    /REFUSED/,
  );
  const local = copy.assertCopyTargets({
    siteUrl: "http://127.0.0.1:3161",
    relayUrl: "http://127.0.0.1:3162",
    env: { SOFTPHONE_LOCAL: "1" },
    allowLoopback: true,
  });
  assert.equal(local.local, true);
});

test("copy numbers: only copy line and caller, never live or protected", () => {
  assert.equal(copy.assertCopyNumber(copy.COPY_SERVICE_TO, "to"), "+12028675303");
  assert.equal(copy.assertCopyNumber(copy.COPY_CALLER_FROM, "from"), "+12028675302");
  assert.throws(() => copy.assertCopyNumber(copy.LIVE_LINE, "to"), /live number/);
  assert.throws(() => copy.assertCopyNumber(copy.PROTECTED_NUMBER, "to"), /protected number/);
  assert.throws(() => copy.assertCopyNumber("+15555550123", "to"), /not a copy number/);
});

test("copy env refuses live, other and non-loopback local addresses and wrong numbers", () => {
  const clean = {
    SOFTPHONE_APP_URL: copy.COPY_SITE_URL + "/",
    SOFTPHONE_RELAY_URL: copy.COPY_RELAY_URL,
    COPY_ALLOWED_NUMBERS: `${copy.COPY_CALLER_FROM},${copy.COPY_SERVICE_TO}`,
  };
  assert.equal(copy.assertCopyEnv(clean, { allowLoopback: false }), true);

  const bad = [
    [{ SOFTPHONE_APP_URL: copy.LIVE_SITE_URL }, /live address/],
    [{ SOFTPHONE_RELAY_URL: copy.LIVE_RELAY_URL }, /live address/],
    [{ SOFTPHONE_RELAY_PROBE_URL: copy.LIVE_RELAY_URL }, /live address/],
    [{ SOFTPHONE_APP_URL: "https://example.com" }, /only .* is allowed/],
    [{ SOFTPHONE_RELAY_URL: "http://127.0.0.1:3162" }, /only .* is allowed/],
    [{ SOME_URL: copy.LIVE_SITE_URL }, /live address/],
    [{ SOFTPHONE_OTHER: copy.LIVE_RELAY_URL }, /live address/],
    [{ COPY_ALLOWED_NUMBERS: copy.LIVE_LINE }, /live number/],
    [{ COPY_ALLOWED_NUMBERS: copy.PROTECTED_NUMBER }, /protected number/],
    [{ COPY_ALLOWED_NUMBERS: " +15555550123" }, /another number/],
    [{ COPY_ALLOWED_NUMBERS: copy.COPY_SERVICE_TO }, /exactly the two copy numbers/],
  ];
  for (const [env, pattern] of bad) {
    assert.throws(() => copy.assertCopyEnv(env, { allowLoopback: false }), pattern, JSON.stringify(env));
  }

  const local = {
    SOFTPHONE_LOCAL: "1",
    SOFTPHONE_APP_URL: "http://127.0.0.1:3161",
    SOFTPHONE_RELAY_URL: "http://127.0.0.1:3160",
  };
  assert.equal(copy.assertCopyEnv(local), true);
  assert.throws(() => copy.assertCopyEnv({ SOFTPHONE_LOCAL: "1", SOFTPHONE_APP_URL: "https://example.com" }), /loopback/);
  assert.throws(() => copy.assertCopyEnv({ SOFTPHONE_LOCAL: "1", SOFTPHONE_APP_URL: copy.LIVE_SITE_URL }), /live address/);
});

test("copy gate accepts live-style cap aliases and exposes them for the shared runner", () => {
  const dir = tempDir();
  const file = path.join(dir, "gate.json");
  fs.writeFileSync(file, JSON.stringify({
    open: true,
    expiry: new Date(NOW + 60 * 60 * 1000).toISOString(),
    approvedNumbers: [...copy.COPY_ALLOWED_NUMBERS],
    spendingCap: 5,
    maxConcurrentCalls: 2,
    maxMinutesPerCall: 3,
    maxMinutes: 20,
  }));
  const read = copy.readCopyGate(file, NOW);
  assert.equal(read.open, true);
  assert.equal(read.gate.maxDollars, 5);
  assert.equal(read.gate.spendingCap, 5);
  assert.equal(read.gate.maxConcurrent, 2);
  assert.equal(read.gate.maxConcurrentCalls, 2);
  assert.equal(read.gate.maxCallMinutes, 3);
  assert.equal(read.gate.maxMinutesPerCall, 3);
  assert.equal(read.gate.maxMinutes, 20);
  assert.equal(read.gate.maxCalls, 30);
});

test("copy gate reads own file and refuses closed, live, over-cap, expired and missing", () => {
  const dir = tempDir();
  const file = path.join(dir, "gate.json");
  assert.equal(copy.readCopyGate(file, NOW).open, false);

  fs.writeFileSync(file, JSON.stringify(OPEN_GATE));
  const open = copy.readCopyGate(file, NOW);
  assert.equal(open.open, true);
  assert.equal(open.gate.maxCalls, 30);
  assert.equal(open.gate.maxDollars, 12);
  assert.equal(open.gate.maxConcurrent, 4);
  assert.equal(open.gate.maxCallMinutes, 5);
  assert.deepEqual(open.gate.approvedNumbers.slice().sort(), [...copy.COPY_ALLOWED_NUMBERS].sort());

  const badCases = [
    { ...OPEN_GATE, open: false },
    { ...OPEN_GATE, live: true },
    { ...OPEN_GATE, siteUrl: copy.LIVE_SITE_URL },
    { ...OPEN_GATE, approvedNumbers: [copy.COPY_SERVICE_TO, copy.LIVE_LINE] },
    { ...OPEN_GATE, approvedNumbers: [copy.COPY_SERVICE_TO, copy.PROTECTED_NUMBER] },
    { ...OPEN_GATE, approvedNumbers: [copy.COPY_SERVICE_TO] },
    { ...OPEN_GATE, maxCalls: 31 },
    { ...OPEN_GATE, spendingCap: 13 },
    { ...OPEN_GATE, maxConcurrentCalls: 5 },
    { ...OPEN_GATE, maxMinutesPerCall: 6 },
    { ...OPEN_GATE, expiry: new Date(NOW - 1).toISOString() },
    { ...OPEN_GATE, expiry: new Date(NOW + 49 * 60 * 60 * 1000).toISOString() },
  ];
  for (const bad of badCases) {
    fs.writeFileSync(file, JSON.stringify(bad));
    assert.equal(copy.readCopyGate(file, NOW).open, false, JSON.stringify(bad));
  }
  fs.writeFileSync(file, "{bad json");
  assert.equal(copy.readCopyGate(file, NOW).open, false);
});

test("QUIET blocks only while newer than .quiet-over", () => {
  const dir = tempDir();
  const quiet = path.join(dir, "QUIET");
  const over = path.join(dir, ".quiet-over");
  assert.equal(copy.quietIsActive(quiet, over), false);
  fs.writeFileSync(quiet, "");
  assert.equal(copy.quietIsActive(quiet, over), true);
  fs.writeFileSync(over, "");
  assert.equal(copy.quietIsActive(quiet, over), false);
  const statAt = (q, o) => (file) => ({ mtimeMs: file === quiet ? q : o });
  assert.equal(copy.quietIsActive(quiet, over, statAt(100, 101)), false);
  assert.equal(copy.quietIsActive(quiet, over, statAt(200, 100)), true);
});

test("ledger limits span runs: calls, concurrency, dollars, reservation settle", () => {
  const dir = tempDir();
  const file = path.join(dir, "calls", "ledger.json");
  const limits = { ...copy.COPY_LIMITS };
  let ledger = copy.loadLedger(file);

  // Reserve and settle a real short call: actual minutes count, not max.
  const [id1] = copy.reserveLedger(ledger, { runId: "run_1", testId: "incoming-answer", count: 1, limits, now: NOW });
  assert.equal(copy.ledgerUsage(ledger, { now: NOW, limits }).active, 1);
  assert.equal(copy.settleLedgerEntries(ledger, [id1], { seconds: 60, ok: true, now: NOW + 60000, limits }), 1);
  copy.finishLedgerRun(ledger, "run_1", { now: NOW + 60000 });
  copy.saveLedger(ledger, file);
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);

  // A second run loads the same file and sees the first run's call.
  ledger = copy.loadLedger(file);
  let usage = copy.ledgerUsage(ledger, { now: NOW + 70000, limits });
  assert.equal(usage.calls, 1);
  assert.equal(usage.active, 0);
  assert.ok(Math.abs(usage.dollars - 0.17) < 1e-9);

  // Concurrent reservations block a fifth call at once.
  const run2 = copy.reserveLedger(ledger, { runId: "run_2", testId: "two", count: 4, limits, now: NOW + 70000 });
  assert.equal(run2.length, 4);
  const overConcurrent = copy.checkLedgerBudget(ledger, { callsNeeded: 1, concurrentNeeded: 1, limits, now: NOW + 70000 });
  assert.equal(overConcurrent.ok, false);
  assert.match(overConcurrent.reason, /concurrent/);
  copy.settleLedgerEntries(ledger, run2, { seconds: 30, ok: true, now: NOW + 100000, limits });

  // Dollar limit: 12 dollars at $0.17/min = 70.58 min. Fill 29 more calls at 5 min.
  ledger = copy.emptyLedger();
  for (let i = 0; i < 20; i += 1) {
    ledger.calls.push({
      id: "c" + i, state: "done", startedAt: new Date(NOW).toISOString(), endedAt: new Date(NOW + 300000).toISOString(),
      seconds: 300, ok: true,
    });
  }
  const dollar = copy.checkLedgerBudget(ledger, { callsNeeded: 2, concurrentNeeded: 2, limits, now: NOW + 2000000 });
  assert.equal(dollar.ok, false);
  assert.match(dollar.reason, /dollar/);

  // Call limit across runs: 30 used blocks the next.
  ledger = copy.emptyLedger();
  for (let i = 0; i < 30; i += 1) {
    ledger.calls.push({ id: "c" + i, state: "done", startedAt: new Date(NOW).toISOString(), endedAt: new Date(NOW).toISOString(), seconds: 1 });
  }
  const capped = copy.checkLedgerBudget(ledger, { callsNeeded: 1, limits, now: NOW });
  assert.equal(capped.ok, false);
  assert.match(capped.reason, /call limit/);
});

test("preCallRefusal combines quiet, gate and ledger", () => {
  const dir = tempDir();
  const quiet = path.join(dir, "QUIET");
  const over = path.join(dir, ".quiet-over");
  const gate = path.join(dir, "gate.json");
  fs.writeFileSync(gate, JSON.stringify(OPEN_GATE));
  const env = {
    SOFTPHONE_COPY_QUIET: quiet,
    SOFTPHONE_COPY_QUIET_OVER: over,
    SOFTPHONE_GATE: gate,
  };
  assert.equal(copy.preCallRefusal({ env, now: NOW, ledger: copy.emptyLedger() }), null);
  fs.writeFileSync(quiet, "");
  assert.match(copy.preCallRefusal({ env, now: NOW, ledger: copy.emptyLedger() }), /QUIET/);
  fs.writeFileSync(over, "");
  assert.equal(copy.preCallRefusal({ env, now: NOW, ledger: copy.emptyLedger() }), null);
  fs.writeFileSync(gate, JSON.stringify({ ...OPEN_GATE, open: false }));
  assert.match(copy.preCallRefusal({ env, now: NOW, ledger: copy.emptyLedger() }), /gate/);
  // Local rehearsal skips the live gate, but quiet still applies.
  fs.writeFileSync(quiet, "");
  fs.writeFileSync(over, "");
  assert.equal(copy.preCallRefusal({ env: { ...env, SOFTPHONE_LOCAL: "1" }, now: NOW, ledger: copy.emptyLedger() }), null);
});

test("copy evidence files are mode 0600 under a 0700 folder", () => {
  const dir = path.join(tempDir(), "evidence");
  const file = copy.writeCopyEvidence(dir, "copy-run", { ok: true });
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  assert.equal(fs.statSync(dir).mode & 0o777, 0o700);
  assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf8")), { ok: true });
});
