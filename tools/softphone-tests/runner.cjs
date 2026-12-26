// Live runner for the version 1 softphone tests.
//
// Safety rules (softphone/SPEC.md + Rob's approval):
//   - Refuses unless cc-swarm/live-test.json clearly allows live calls.
//   - Refuses unless nobody else is on a call on the test numbers' connections.
//   - Never exceeds the approval caps: $12, 30 calls, 4 at once, 5 minutes a call.
//   - Only the three approved numbers are used (+12028675300, +12028675302,
//     +12028675303). The service line is never dialed from the browser.
//   - Hangs up everything it started at the end, even after an error/crash.
//   - Writes evidence (no secrets) with mode 0600 under evidence/softphone/.
//   - Delay is measured on every call; tests run one at a time so a delay
//     measurement never shares the line/relay with another call.
//
// Usage:
//   node tools/softphone-tests/runner.cjs            # plan + safety checks (no calls)
//   node tools/softphone-tests/runner.cjs --execute  # place the 4 calls after checks pass
//   Options: --only=id1,id2  --app-url=https://...  --evidence-dir=/path
//   DELAY_MARKS=1 swaps the delay test for marks-run-delay.cjs (marks helper
//   attached; numbers only). The runner still opens/stops the app test run.
"use strict";
const fs = require("node:fs");
const path = require("node:path");
const config = require("./config.cjs");
const liveOps = require("./live/live-ops.cjs");

const args = config.parseArgs();

function say(line = "") {
  console.log(line);
}

function refusal(reason) {
  say("REFUSED: " + reason);
  return 2;
}

function num(ms) {
  return Math.round(ms);
}

function writeEvidence(dir, evidence) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const file = path.join(dir, `${config.COPY ? "copy" : "live"}-v1-${stamp}.json`);
  fs.writeFileSync(file, JSON.stringify(evidence, null, 2), { mode: 0o600 });
  try {
    fs.chmodSync(file, 0o600);
  } catch {}
  return file;
}

function runChild(testDef, env, timeoutMs, onChild) {
  return new Promise((resolve) => {
    const { spawn } = require("node:child_process");
    const marksDelay = process.env.DELAY_MARKS === "1" && testDef.id === "delay";
    const script = marksDelay ? path.join(__dirname, "marks-run-delay.cjs") : path.join(__dirname, "tests", testDef.file);
    const started = Date.now();
    const keepLocal = config.COPY && require("./copy.cjs").isLocalRehearsal(process.env);
    const child = spawn(process.execPath, [script], {
      cwd: __dirname,
      env: {
        ...process.env,
        ...env,
        ...(keepLocal
          ? { SOFTPHONE_LOCAL: process.env.SOFTPHONE_LOCAL || "1", SOFTPHONE_FAKE_TELNYX_URL: process.env.SOFTPHONE_FAKE_TELNYX_URL || "" }
          : { SOFTPHONE_LOCAL: "", SOFTPHONE_FAKE_TELNYX_URL: "" }),
        SOFTPHONE_RESULT: "1",
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    if (onChild) onChild(child);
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
        id: testDef.id,
        code,
        timedOut,
        result,
        durationMs: Date.now() - started,
        out: out
          .split("\n")
          .filter((l) => l && !l.startsWith("SOFTPHONE_RESULT"))
          .slice(-30)
          .join("\n"),
        err: err.trim().split("\n").slice(-12).join("\n"),
      });
    });
  });
}

async function main() {
  const copyRules = require("./copy.cjs");
  if (config.COPY) {
    const quiet = copyRules.preCallRefusal({ env: process.env });
    if (quiet) return refusal(quiet);
  }
  const gate = config.readGate();
  if (!gate.open) return refusal(gate.reason);

  const all = config.enabledTests();
  const only = typeof args.only === "string" ? new Set(args.only.split(",").map((s) => s.trim()).filter(Boolean)) : null;
  const tests = only ? all.filter((t) => only.has(t.id)) : all;
  if (!tests.length) return refusal("no matching enabled tests (" + all.map((t) => t.id).join(", ") + ")");

  const appUrl = String(
    args["app-url"] || process.env.SOFTPHONE_APP_URL || (config.COPY ? copyRules.copySiteUrl() : ""),
  ).replace(/\/$/, "");
  if (!appUrl) return refusal("SOFTPHONE_APP_URL or --app-url is required");
  if (config.COPY) {
    const relayUrl = process.env.SOFTPHONE_RELAY_URL || copyRules.copyRelayUrl();
    try {
      copyRules.assertCopyTargets({ siteUrl: appUrl, relayUrl, env: process.env });
    } catch (error) {
      return refusal(String(error.message || error));
    }
  }
  if (!process.env.TELNYX_API_KEY) return refusal("TELNYX_API_KEY is not set in this process (do not read .env into test tools)");

  const caps = gate.gate;
  const plannedCalls = tests.reduce((n, t) => n + (t.calls || 1), 0);
  if (plannedCalls > caps.maxCalls) {
    return refusal(`planned calls ${plannedCalls} exceed gate maxCalls ${caps.maxCalls}`);
  }
  if (caps.maxConcurrentCalls < 1) return refusal("gate maxConcurrentCalls is 0");

  // Nobody else on a call: check every relevant connection reports 0 active calls.
  const active = await liveOps.inspectAccountActiveCalls();
  if (!active.ok) {
    const detail = active.checked
      .map((c) => `${c.label}:${c.error ? c.error : c.count}`)
      .join(", ")
      .slice(0, 400);
    return refusal(`could not confirm the lines are clear (${active.totalActive} active; ${detail})`);
  }
  say(`Lines clear: ${active.checked.length} connection(s) checked, 0 active calls.`);

  say(`Gate open until ${caps.expiry}. Caps: $${caps.spendingCap}, ${caps.maxCalls} calls, ${caps.maxConcurrentCalls} at once, ${caps.maxMinutesPerCall} min/call.`);
  say(`Numbers allowed: ${gate.gate.approvedNumbers.map(config.maskNumber).join(", ")}.`);
  say(`Planned version 1 tests (${tests.length}, ${plannedCalls} call${plannedCalls === 1 ? "" : "s"}, one at a time):`);
  for (const t of tests) say(`  - ${t.id}: ${t.title}`);

  if (!args.execute) {
    say("Dry run only: no calls placed. Add --execute to run them.");
    return 0;
  }

  const evidenceDir = String(args["evidence-dir"] || config.LIVE_EVIDENCE_DIR);
  const evidence = {
    startedAt: new Date().toISOString(),
    mode: config.COPY ? "copy" : "live",
    version: 1,
    appUrl,
    gate: {
      expiry: caps.expiry,
      spendingCap: caps.spendingCap,
      maxCalls: caps.maxCalls,
      maxConcurrentCalls: caps.maxConcurrentCalls,
      maxMinutes: caps.maxMinutes,
      maxMinutesPerCall: caps.maxMinutesPerCall,
      allowedNumbers: gate.gate.approvedNumbers.map(config.maskNumber),
    },
    preflight: { linesClear: true, checked: active.checked },
    tests: [],
    cleanup: null,
    notes: [],
  };

  // Start the app's test-run gate when that route exists (older builds use it
  // to allow calls to/from the test numbers and cap spend).
  let operatorCookie = null;
  let testRunStarted = false;
  try {
    operatorCookie = await liveOps.operatorLogin(appUrl);
    const start = await liveOps.appRequest(appUrl, operatorCookie, "POST", "/api/test-run", {
      action: "start",
      minutes: caps.maxMinutes,
      maxCalls: caps.maxCalls,
    });
    if (start.ok && start.json?.testRun?.active !== false) {
      testRunStarted = true;
      evidence.testRun = { id: start.json?.testRun?.id || null, maxCalls: caps.maxCalls, minutes: caps.maxMinutes };
      say("App test run started: calls allowed only on the approved test numbers.");
    } else if (start.status === 404) {
      evidence.notes.push("app has no /api/test-run route; continuing without test-run gate");
      say("Note: app has no /api/test-run route; continuing without test-run gate.");
    } else {
      return refusal(`could not start the app test run (status ${start.status})`);
    }
  } catch (error) {
    return refusal("preflight login/test-run failed: " + String(error.message || error).slice(0, 160));
  }

  let currentChild = null;
  let interrupted = null;
  let cleanupDone = false;
  const startedAt = Date.now();

  async function cleanup(reason) {
    if (cleanupDone) return evidence.cleanup;
    cleanupDone = true;
    const out = { reason, at: new Date().toISOString(), hungUp: [], testRunStopped: false };
    try {
      if (currentChild && currentChild.exitCode === null) {
        try {
          currentChild.kill("SIGKILL");
        } catch {}
      }
      const after = await liveOps.inspectAccountActiveCalls();
      if (after.activeCallControlIds.length) {
        out.hungUp = await liveOps.hangupTelnyxLeftovers(after.activeCallControlIds);
      }
      const finalCheck = await liveOps.inspectAccountActiveCalls();
      out.remainingActive = finalCheck.totalActive;
      if (operatorCookie && testRunStarted) {
        try {
          const stop = await liveOps.appRequest(appUrl, operatorCookie, "POST", "/api/test-run", { action: "stop" });
          out.testRunStopped = stop.ok;
          // Confirm test mode is really off after the stop.
          let st = await liveOps.appState(appUrl, operatorCookie).catch(() => null);
          out.testRunActiveAfterStop = Boolean(st?.testRun?.active);
          if (out.testRunActiveAfterStop) {
            const again = await liveOps.appRequest(appUrl, operatorCookie, "POST", "/api/test-run", { action: "stop" }).catch(() => null);
            out.testRunStopRetry = Boolean(again?.ok);
            st = await liveOps.appState(appUrl, operatorCookie).catch(() => null);
            out.testRunActiveAfterStop = Boolean(st?.testRun?.active);
          }
        } catch {}
      }
    } catch (error) {
      out.error = String(error.message || error).slice(0, 200);
    }
    evidence.cleanup = out;
    evidence.endedAt = new Date().toISOString();
    evidence.durationMs = Date.now() - startedAt;
    try {
      evidence.evidenceFile = writeEvidence(evidenceDir, evidence);
      out.evidenceFile = evidence.evidenceFile;
    } catch (error) {
      out.evidenceError = String(error.message || error).slice(0, 160);
    }
    return out;
  }

  for (const sig of ["SIGINT", "SIGTERM"]) {
    process.on(sig, async () => {
      interrupted = sig;
      say(`\n${sig} received: hanging up and cleaning up…`);
      const clean = await cleanup("signal_" + sig);
      say(`Cleanup: ${JSON.stringify({ hungUp: clean.hungUp?.length || 0, remainingActive: clean.remainingActive, testRunStopped: clean.testRunStopped })}`);
      if (clean.evidenceFile) say("Evidence: " + clean.evidenceFile);
      process.exit(sig === "SIGINT" ? 130 : 143);
    });
  }

  let exitCode = 0;
  let callsStarted = 0;
  let estMinutes = 0;
  try {
    for (const testDef of tests) {
      // Budget guards before each call.
      const callsNeeded = testDef.calls || 1;
      if (callsStarted + callsNeeded > caps.maxCalls) {
        evidence.tests.push({ id: testDef.id, skipped: true, reason: "maxCalls cap" });
        say(`SKIP ${testDef.id}: maxCalls cap reached`);
        exitCode = 1;
        continue;
      }
      const worstMinutes = estMinutes + caps.maxMinutesPerCall * callsNeeded;
      if (worstMinutes > caps.maxMinutes || worstMinutes * config.HARD_CAPS.minuteCostUsd > caps.spendingCap) {
        evidence.tests.push({ id: testDef.id, skipped: true, reason: "budget cap would be exceeded" });
        say(`SKIP ${testDef.id}: budget cap would be exceeded`);
        exitCode = 1;
        continue;
      }
      // Copy mode: check the shared ledger budget and quiet flag before each test.
      if (config.COPY) {
        const quiet = copyRules.preCallRefusal({ env: process.env });
        if (quiet) {
          evidence.tests.push({ id: testDef.id, skipped: true, reason: quiet });
          say(`SKIP ${testDef.id}: ${quiet}`);
          exitCode = 1;
          continue;
        }
        const budget = copyRules.checkLedgerBudget(copyRules.loadLedger(), { callsNeeded, concurrentNeeded: callsNeeded });
        if (!budget.ok) {
          evidence.tests.push({ id: testDef.id, skipped: true, reason: budget.reason });
          say(`SKIP ${testDef.id}: ${budget.reason}`);
          exitCode = 1;
          continue;
        }
      }
      // Lines must be clear before each call.
      const before = await liveOps.inspectAccountActiveCalls();
      if (!before.ok) {
        evidence.tests.push({ id: testDef.id, skipped: true, reason: "lines not clear before test" });
        say(`SKIP ${testDef.id}: lines not clear before test (${before.totalActive} active)`);
        exitCode = 1;
        continue;
      }
      callsStarted += callsNeeded;
      const env = { SOFTPHONE_APP_URL: appUrl };
      const timeoutMs = Math.min(((testDef.maxSeconds || 110) + 20) * 1000, caps.maxMinutesPerCall * (testDef.waves || 1) * 60 * 1000 + 15000);
      say(`RUN ${testDef.id} — ${testDef.title}`);
      const run = await runChild(testDef, env, timeoutMs, (child) => {
        currentChild = child;
      });
      currentChild = null;
      const ok = Boolean(run.result?.ok) && run.code === 0 && !run.timedOut;
      const lineMinutes = Number(run.result?.details?.lineMinutes);
      const minutes =
        Number.isFinite(lineMinutes) && lineMinutes > 0
          ? lineMinutes
          : (run.durationMs / 60000) * callsNeeded;
      estMinutes += Math.min(minutes, caps.maxMinutesPerCall * callsNeeded);
      evidence.tests.push({
        id: testDef.id,
        ok,
        timedOut: run.timedOut,
        durationMs: run.durationMs,
        problems: run.result?.problems || [],
        checks: run.result?.checks || [],
        details: run.result?.details || {},
        delay: run.result?.details?.delay || null,
      });
      say(`${ok ? "PASS" : "FAIL"} ${testDef.id} (${(run.durationMs / 1000).toFixed(1)}s)`);
      if (process.env.DELAY_MARKS === "1" && testDef.id === "delay" && run.out) {
        for (const line of run.out.split("\n")) {
          const t = line.trim();
          if (t.startsWith("marks:") || t.startsWith("delay json:")) say("  " + t);
        }
      }
      // Timing tests print one comparison table; show it in the live run.
      if (["times", "busy"].includes(testDef.id) && run.out && run.result) {
        const lines = run.out.split("\n");
        const a = lines.findIndex((l) => l.trim() === "TIMES-TABLE-BEGIN");
        const b = lines.findIndex((l) => l.trim() === "TIMES-TABLE-END");
        const table = a >= 0 && b > a ? lines.slice(a, b + 1) : lines.slice(-24);
        say(table.map((l) => "  " + l).join("\n"));
      }
      if (run.result?.details?.delay && run.out) {
        const line = run.out.split("\n").find((l) => l.trim().startsWith("delay:"));
        if (line) say("  " + line.trim());
      }
      if (!ok) {
        exitCode = 1;
        for (const p of run.result?.problems || []) say("  problem: " + p);
        if (!run.result) {
          if (run.timedOut) say("  test process was killed after timeout");
          if (run.out) say("  output tail:\n" + run.out.split("\n").map((l) => "    " + l).join("\n"));
          if (run.err) say("  stderr tail:\n" + run.err.split("\n").map((l) => "    " + l).join("\n"));
        }
        // Stop early on a failure that suggests calls are not hanging up.
        const afterFailure = await liveOps.inspectAccountActiveCalls();
        if (!afterFailure.ok && afterFailure.totalActive > 0) {
          evidence.notes.push(`stopped after ${testDef.id}: ${afterFailure.totalActive} call(s) still active`);
          say("Stopping early: a call is still active after the failure.");
          break;
        }
      }
    }
  } finally {
    if (!interrupted) {
      const clean = await cleanup("finished");
      const line = `Cleanup: hung up ${clean.hungUp?.length || 0}; remaining active ${clean.remainingActive ?? "unknown"}; test run stopped ${clean.testRunStopped}.`;
      say(line);
      if (clean.evidenceFile) say("Evidence: " + clean.evidenceFile);
      const passed = evidence.tests.filter((t) => t.ok).length;
      const failed = evidence.tests.filter((t) => !t.ok && !t.skipped).length;
      const skipped = evidence.tests.filter((t) => t.skipped).length;
      say(`Live summary: ${passed} passed, ${failed} failed, ${skipped} skipped; calls ${callsStarted}/${caps.maxCalls}; est $${(estMinutes * config.HARD_CAPS.minuteCostUsd).toFixed(2)} of $${caps.spendingCap}.`);
      if (clean.remainingActive && clean.remainingActive > 0) exitCode = 1;
    }
  }
  process.exit(exitCode);
}

main()
  .then((code) => {
    process.exit(typeof code === "number" ? code : 0);
  })
  .catch(async (error) => {
    console.error("runner error: " + String(error.message || error).slice(0, 300));
    process.exit(1);
  });
