import { writeFileSync, mkdirSync, readFileSync, existsSync } from "node:fs";
import path from "node:path";
import { PATHS, READINESS_STAGES, REPO_ROOT } from "./config.mjs";
import { aggregateResourceStatus, computeConfigFingerprint, summarizeCoverage } from "./coverage.mjs";
import { readLiveGate } from "./live-gate.mjs";
import { nowIso } from "./store.mjs";

function taskSummary(tasks) {
  const byStatus = {};
  for (const task of tasks) byStatus[task.status] = (byStatus[task.status] || 0) + 1;
  return byStatus;
}

export function calculateReadiness(controller) {
  const tasks = controller.store.listTasks();
  const evidence = controller.store.listEvidence();
  const coverage = controller.store.listCoverage();
  const restore = controller.store.listRestoreJournal();
  const testResources = controller.store.listTestResources();
  const totals = taskSummary(tasks);
  const root = controller.root || PATHS.root;
  const reportsDir = path.join(root, "reports");
  const checklistPath = path.join(reportsDir, "HUMAN_CHECKLIST.md");
  const gate = readLiveGate(path.join(root, "live-test.json"), controller.now());
  const completion = controller.store.getMeta("human_accepted") === "1";
  const deployApproved = controller.store.getMeta("deploy_approved") === "1";

  const hasPassedTask = (totals.passed ?? 0) > 0;
  const inFlight = (totals.running ?? 0) + (totals.queued ?? 0) + (totals.review ?? 0);
  const devReady = hasPassedTask && inFlight === 0 && (totals.blocked ?? 0) === 0;
  const automatedEvidence = evidence.some(
    (e) =>
      e.status === "PASSED" &&
      (e.type === "unit" || e.type === "static") &&
      (e.test_id.includes("full-suite") || e.test_id.includes("automated")),
  );
  const aiReviewed = evidence.some(
    (e) => e.reviewer_verdict === "pass" && e.reviewer_model && e.author_model && e.reviewer_model !== e.author_model,
  );
  const cleanupPending =
    restore.some(
      (r) =>
        r.status === "pending" ||
        r.status === "conflict" ||
        r.conflict === 1 ||
        r.status === "pending_no_handler",
    ) || testResources.some((r) => r.status === "allocated");
  const livePassed = evidence.some((e) => e.type === "live" && e.status === "PASSED");
  const humanChecklist =
    existsSync(checklistPath) &&
    readFileSync(checklistPath, "utf8").includes("AWAITING_HUMAN_VERIFICATION");

  const stages = {
    Development: {
      status: devReady ? "ready" : inFlight > 0 ? "in_progress" : (totals.blocked ?? 0) > 0 ? "blocked" : "not_ready",
      detail: `tasks=${JSON.stringify(totals)}`,
    },
    "Automated tests passed": {
      status: automatedEvidence ? "ready" : "not_ready",
      detail: automatedEvidence ? "full-suite evidence recorded" : "no full-suite PASSED evidence recorded",
    },
    "AI-assisted passed": {
      status: aiReviewed ? "ready" : "not_ready",
      detail: aiReviewed ? "independent different-model review evidence recorded" : "no different-model reviewer evidence",
    },
    "Cleanup verified": {
      status: cleanupPending ? "not_ready" : "ready",
      detail: cleanupPending ? "pending restore journal or allocated test resources" : "no pending test resources or restore journal entries",
    },
    "Production-equivalent passed": {
      status: livePassed ? "ready" : "blocked",
      detail: livePassed ? "live evidence recorded" : "requires owner live-test gate and real phones",
    },
    "Awaiting human": {
      status: humanChecklist ? "ready" : "not_ready",
      detail: humanChecklist ? "human checklist present with AWAITING_HUMAN_VERIFICATION rows" : "human checklist missing",
    },
    "Human accepted": {
      status: completion ? "ready" : "not_ready",
      detail: completion ? "owner recorded acceptance" : "owner has not recorded human acceptance",
    },
    "Demo ready": {
      status:
        devReady && automatedEvidence && aiReviewed && !cleanupPending
          ? "ready_for_owner_demo"
          : "not_ready",
      detail: "local fictional demo only; never means production-ready",
    },
    "Deployment ready": {
      status:
        livePassed && completion && deployApproved && gate.open
          ? "ready"
          : "blocked",
      detail: "requires live pass, human acceptance, owner deploy approval, and open gate",
    },
  };
  return {
    computed_at: nowIso(controller.now()),
    stages,
    order: READINESS_STAGES,
    live_gate: gate.open ? "open" : "closed",
    note: "Readiness is computed by the controller from stored evidence. No agent may declare it.",
  };
}

export function readinessText(readiness) {
  return readiness.order
    .map((stage) => `${stage}: ${readiness.stages[stage].status} — ${readiness.stages[stage].detail}`)
    .join("\n");
}

export function writeHumanChecklist(controller) {
  const root = controller.root || PATHS.root;
  const reportsDir = path.join(root, "reports");
  const checklistPath = path.join(reportsDir, "HUMAN_CHECKLIST.md");
  mkdirSync(reportsDir, { recursive: true });
  const rows = [
    ["H1", "Call a real reachable staff phone from the agent workspace and confirm both sides hear audio."],
    ["H2", "Confirm the incoming-call ringer is actually audible on the agent computer when a call is offered."],
    ["H3", "Confirm the ringer stops at answer, decline, caller hangup, timeout, reassignment, sign-out, and connection loss."],
    ["H4", "Confirm with two browser tabs open that only one tab rings."],
    ["H5", "Confirm the Enable ringer / Test ring flow works in the owner's real browser (Chrome/Safari/Edge as used)."],
    ["H6", "Confirm per-agent volume, mute, and ringtone selection persists between visits."],
    ["H7", "Confirm a real external staff phone for Maya, Luis, and Priya works after saving in Setup."],
    ["H8", "Confirm optional desktop notification shows queue only, never caller details."],
    ["H9", "Complete the production-equivalent pass on every approved number and agent phone after cleanup."],
  ];
  const lines = [
    "# Human verification checklist",
    "",
    "Generated by the controller. These rows are intentionally `AWAITING_HUMAN_VERIFICATION`.",
    "No agent may fill these in. A machine cannot confirm that a human heard audio or saw a visible alert.",
    "",
    "| ID | Check | Status | Owner note |",
    "| --- | --- | --- | --- |",
    ...rows.map(([id, text]) => `| ${id} | ${text} | AWAITING_HUMAN_VERIFICATION | |`),
    "",
    "Live-test gate: " + (readLiveGate(path.join(root, "live-test.json"), controller.now()).open ? "open" : "closed"),
    `Generated: ${nowIso(controller.now())}`,
    "",
  ];
  writeFileSync(checklistPath, lines.join("\n"));
  return checklistPath;
}

export function generateReport(controller) {
  const root = controller.root || PATHS.root;
  const reportsDir = path.join(root, "reports");
  const latestReport = path.join(reportsDir, "latest.md");
  mkdirSync(reportsDir, { recursive: true });
  const status = controller.getStatus();
  const tasks = controller.store.listTasks();
  const workers = controller.store.listWorkers();
  const running = controller.runningWorkers();
  const attempts = controller.store.listAttempts();
  const evidence = controller.store.listEvidence();
  const coverage = controller.store.listCoverage();
  const usage = controller.store.listUsage();
  const restore = controller.store.listRestoreJournal();
  const resources = controller.store.listTestResources();
  const readiness = calculateReadiness(controller);
  const gate = readLiveGate(path.join(root, "live-test.json"), controller.now());
  const covSummary = summarizeCoverage(coverage);

  let intended = {};
  try {
    intended = JSON.parse(readFileSync(PATHS.intendedConfig, "utf8"));
  } catch {
    intended = {};
  }

  const groupedCoverage = new Map();
  for (const row of coverage) {
    if (!groupedCoverage.has(row.resource)) groupedCoverage.set(row.resource, []);
    groupedCoverage.get(row.resource).push(row);
  }
  const phoneRows = [...groupedCoverage.entries()]
    .map(([resource, rows]) => ({ resource, row: rows[0], status: aggregateResourceStatus(rows) }))
    .filter((entry) => entry.row.resource_type === "phone_number" || entry.row.resource_type === "agent_phone");
  const livePhoneRows = phoneRows.filter((entry) => {
    const p = entry.row.phone_number || "";
    return (intended.numbers || []).some((n) => n.number === p) || entry.row.resource_type === "agent_phone";
  });
  const neverTested = [...groupedCoverage.entries()]
    .map(([resource, rows]) => ({ resource, row: rows[0], status: aggregateResourceStatus(rows) }))
    .filter((entry) => entry.status === "NOT_TESTED");

  const blocked = tasks.filter((t) => t.status === "blocked" || t.failure_count > 0);
  const workersById = new Map(workers.map((w) => [w.id, w]));
  const usageTotals = usage.reduce(
    (acc, row) => {
      acc.tokens_in += row.tokens_in;
      acc.tokens_out += row.tokens_out;
      acc.cost_usd += row.cost_usd;
      acc.estimated = acc.estimated || Boolean(row.estimated);
      return acc;
    },
    { tokens_in: 0, tokens_out: 0, cost_usd: 0, estimated: false },
  );
  const lastCommit =
    evidence
      .filter((e) => e.commit_sha)
      .map((e) => e.commit_sha)
      .at(0) ||
    controller.store.getMeta("last_verified_commit") ||
    "none";

  const drift = controller.store.getMeta("reconcile_summary") || "not yet reconciled with Telnyx (live gate closed; GET-only readonly runner available)";
  const assistants = (intended.assistants || []).map(
    (a) => `${a.id} (${a.name}, classification=${a.classification}, operationalCallPath=${Boolean(a.operationalCallPath)})`,
  );

  const lines = [
    "# Contact Center Swarm report",
    "",
    `Generated: ${nowIso(controller.now())}`,
    `Swarm state: ${status.state}${status.pause_reason ? ` (${status.pause_reason})` : ""}`,
    `Live-test gate: ${gate.open ? "OPEN" : "CLOSED"} — ${gate.reason}`,
    `Last verified commit: ${lastCommit}`,
    "",
    "## What each worker is doing",
    "",
  ];
  if (running.length === 0) {
    lines.push("No workers are running.");
  } else {
    for (const worker of running) {
      lines.push(
        `- ${worker.agent} (${worker.model}) worker=${worker.id} task=${worker.task_id || "none"} pid=${worker.pid || "?"} session=${worker.session_id || "?"}`,
      );
    }
  }
  const recent = attempts.slice(-8).reverse();
  if (recent.length) {
    lines.push("", "Recent attempts:");
    for (const a of recent) {
      lines.push(
        `- ${a.task_id} attempt ${a.attempt_no} ${a.agent} (${a.model}) status=${a.status} session=${a.session_id || "?"} log=${a.log_path || "n/a"}`,
      );
    }
  }
  lines.push(
    "",
    "## What is broken or blocked",
    "",
  );
  const blockedTasks = tasks.filter((t) => t.status === "blocked");
  const failedTasks = tasks.filter((t) => t.failure_count > 0 && t.status !== "passed");
  if (blockedTasks.length === 0 && failedTasks.length === 0) {
    lines.push("No blocked or failed tasks in the backlog.");
  } else {
    for (const task of [...new Set([...blockedTasks, ...failedTasks])]) {
      lines.push(`- ${task.id} — ${task.title} — status=${task.status} failures=${task.failure_count}${task.blocked_reason ? ` — ${task.blocked_reason}` : ""}`);
    }
  }
  lines.push("", "## What was never tested", "");
  lines.push(`Coverage total: ${covSummary.total}; statuses: ${Object.entries(covSummary.byStatus).map(([k, v]) => `${k}=${v}`).join(", ") || "none"}`);
  lines.push(`Never tested resources: ${neverTested.length}`);
  for (const row of neverTested.slice(0, 15)) {
    lines.push(`- ${row.resource} — ${row.row.label || ""}`);
  }
  if (neverTested.length > 15) lines.push(`- ... and ${neverTested.length - 15} more`);
  lines.push(
    "",
    "## Status per phone number and agent phone",
    "",
    "| Resource | Phone | Status | Note |",
    "| --- | --- | --- | --- |",
    ...livePhoneRows.map(
      (entry) =>
        `| ${entry.row.resource} | ${entry.row.phone_number || "SIP/unconfigured"} | ${entry.status} | ${entry.row.label || ""}${entry.row.reason ? ` — ${entry.row.reason}` : ""} |`,
    ),
    "",
    "## Assistants still assigned",
    "",
    ...(assistants.length ? assistants.map((a) => `- ${a}`) : ["- No assistants in intended configuration."]),
    "- Operational call path must stay assistant-free; test assistant remains test-only and is not verified against Telnyx until GET-only reconciliation runs.",
    "",
    "## Configuration drift",
    "",
    drift,
    "",
    "## Outstanding cleanup",
    "",
    `- Pending restore journal entries: ${restore.filter((r) => r.status === "pending").length}`,
    `- Open restore conflicts: ${restore.filter((r) => r.conflict === 1).length}`,
    `- Allocated test resources: ${resources.filter((r) => r.status === "allocated").length}`,
    "",
    "## Token use",
    "",
    `- Tokens in (estimated where flagged): ${usageTotals.tokens_in}`,
    `- Tokens out (estimated where flagged): ${usageTotals.tokens_out}`,
    `- Cost USD: ${usageTotals.cost_usd.toFixed(2)} (litellm internal models; no paid fallback)`,
    ...Object.values(
      usage.reduce((acc, row) => {
        const key = `${row.agent || "unknown"}:${row.model || "unknown"}`;
        if (!acc[key]) acc[key] = { key, tokens: 0 };
        acc[key].tokens += row.tokens_in + row.tokens_out;
        return acc;
      }, {}),
    ).map((x) => `- ${x.key}: ${x.tokens} tokens`),
    "",
    "## Readiness (computed by controller)",
    "",
    ...readiness.order.map((stage) => `- ${stage}: ${readiness.stages[stage].status} — ${readiness.stages[stage].detail}`),
    "",
    "## What needs the owner",
    "",
    "- Approve or decline live tests (owner creates `cc-swarm/live-test.json` with approved numbers, destinations, caps, spending cap, expiry).",
    "- Provide real reachable external staff phone numbers for Maya, Luis, and Priya (never test fixtures or retired lines).",
    "- Approve any push or deployment (none has been pushed or deployed by the swarm).",
    "- Complete `cc-swarm/reports/HUMAN_CHECKLIST.md` (audio, audible ringer, notifications, real phone paths).",
    "- Answer compliance/legal questions in `docs/COMPLIANCE_GAPS.md`.",
    "",
  );
  writeFileSync(latestReport, lines.join("\n"));
  writeFileSync(
    path.join(reportsDir, "readiness.json"),
    JSON.stringify(
      {
        status,
        readiness,
        coverage: covSummary,
        generated_at: nowIso(controller.now()),
      },
      null,
      2,
    ),
  );
  controller.store.audit("controller", "report_generated", null, latestReport);
  return { path: latestReport, readiness };
}
