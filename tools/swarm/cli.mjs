#!/usr/bin/env node
import { spawn } from "node:child_process";
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { AGENTS, COVERAGE_STATUSES, PATHS, REPO_ROOT, READINESS_STAGES, SWARM_AGENT_NAMES } from "./config.mjs";
import { SwarmController } from "./controller.mjs";
import { coverageText, generateCoverage, summarizeCoverage } from "./coverage.mjs";
import { createDashboardServer, startDashboard } from "./dashboard.mjs";
import { readLiveGate } from "./live-gate.mjs";
import { reconcile } from "./reconcile.mjs";
import { calculateReadiness, generateReport, readinessText, writeHumanChecklist } from "./report.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));

function rootAndDb() {
  const root = process.env.CC_SWARM_ROOT?.trim() || PATHS.root;
  const dbPath = process.env.CC_SWARM_DB_PATH?.trim() || path.join(root, "swarm.db");
  return { root, dbPath };
}

function openController() {
  const { root, dbPath } = rootAndDb();
  return new SwarmController({ root, dbPath, repoRoot: REPO_ROOT });
}

function parseArgs(argv) {
  const positional = [];
  const flags = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg.startsWith("--")) {
      const key = arg.slice(2);
      const next = argv[i + 1];
      if (next !== undefined && !next.startsWith("--")) {
        flags[key] = next;
        i++;
      } else {
        flags[key] = true;
      }
    } else {
      positional.push(arg);
    }
  }
  return { positional, flags };
}

function print(value) {
  if (typeof value === "string") console.log(value);
  else console.log(JSON.stringify(value, null, 2));
}

function pidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function startSwarm() {
  const { root, dbPath } = rootAndDb();
  mkdirSync(path.join(root, "logs"), { recursive: true });
  const pidFile = path.join(root, "controller.pid");
  if (existsSync(pidFile)) {
    const oldPid = Number(readFileSync(pidFile, "utf8").trim());
    if (oldPid && pidAlive(oldPid)) {
      print(`Swarm controller already running (pid ${oldPid}).`);
      return;
    }
  }
  const controller = new SwarmController({ root, dbPath, repoRoot: REPO_ROOT });
  controller.setState("start");
  controller.close();
  const logPath = path.join(root, "logs", "controller.log");
  const fd = openSync(logPath, "a");
  const child = spawn(process.execPath, [path.join(HERE, "daemon.mjs")], {
    cwd: REPO_ROOT,
    env: { ...process.env, CC_SWARM_ROOT: root, CC_SWARM_DB_PATH: dbPath },
    detached: true,
    stdio: ["ignore", fd, fd],
  });
  child.unref();
  closeSync(fd);
  writeFileSync(pidFile, `${child.pid}\n`);
  await sleep(800);
  if (!pidAlive(child.pid)) {
    print(`Swarm controller failed to stay running. See ${logPath}`);
    process.exitCode = 1;
    return;
  }
  print(`Swarm controller started (pid ${child.pid}). Logs: ${logPath}`);
}

async function stopSwarm() {
  const { root, dbPath } = rootAndDb();
  const pidFile = path.join(root, "controller.pid");
  if (existsSync(pidFile)) {
    const pid = Number(readFileSync(pidFile, "utf8").trim());
    if (pid && pidAlive(pid)) {
      try {
        process.kill(pid, "SIGTERM");
      } catch {
        // ignore
      }
      for (let i = 0; i < 20; i++) {
        if (!pidAlive(pid)) break;
        await sleep(100);
      }
      if (pidAlive(pid)) {
        try {
          process.kill(pid, "SIGKILL");
        } catch {
          // ignore
        }
      }
    }
    try {
      unlinkSync(pidFile);
    } catch {
      // ignore
    }
  }
  const controller = new SwarmController({ root, dbPath, repoRoot: REPO_ROOT });
  controller.setState("stop");
  controller.close();
  print("Swarm controller stopped.");
}

function logPathFor(root) {
  return path.join(root, "logs", "controller.log");
}

async function main() {
  const { positional, flags } = parseArgs(process.argv.slice(2));
  const command = positional[0] || "help";
  const { root, dbPath } = rootAndDb();

  if (command === "help" || command === "--help" || command === "-h") {
    print(
      [
        "Contact Center Swarm CLI",
        "",
        "Usage: node tools/swarm/cli.mjs <command> [options]",
        "",
        "Commands:",
        "  start                 start the background controller + read-only dashboard (127.0.0.1:3199)",
        "  stop                  stop the controller",
        "  pause [reason]        pause scheduling",
        "  resume                resume scheduling",
        "  status                show state, task counts, running workers, coverage",
        "  tasks                 list tasks (--json, --status <status>)",
        "  agents                list six swarm agents and configured litellm models",
        "  audit                 show recent audit/evidence/decision log",
        "  coverage              print generated coverage (--generate to refresh from code/config, --json)",
        "  reconcile             compare intended config / GET-only inventory (--live-readonly, --json)",
        "  integrate <task>      integrate an accepted task worktree into swarm/integration",
        "  report                write cc-swarm/reports/latest.md and HUMAN_CHECKLIST.md",
        "  costs                 token use summary",
        "  readiness             controller-computed readiness stages",
        "  dashboard             run read-only dashboard in foreground (--port 3199)",
        "  rca <task> --root-cause ... --approach ...   record required root-cause and new approach",
        "  task-note <task> --decision ... --rationale ...",
        "  init                  initialize DB and seed backlog",
      ].join("\n"),
    );
    return;
  }

  if (command === "start") return startSwarm();
  if (command === "stop") return stopSwarm();

  if (command === "dashboard") {
    const port = Number(flags.port || process.env.CC_SWARM_DASHBOARD_PORT || 3199);
    const { server, host, port: actual } = await startDashboard({ port, host: "127.0.0.1", root, dbPath });
    print(`Read-only swarm dashboard: http://${host}:${actual}`);
    await new Promise((resolve) => {
      process.on("SIGTERM", resolve);
      process.on("SIGINT", resolve);
    });
    await new Promise((resolve) => server.close(resolve));
    return;
  }

  const controller = openController();
  try {
    if (command === "init") {
      await generateCoverage(controller, { repoRoot: REPO_ROOT });
      const status = controller.getStatus();
      if (flags.json) print(status);
      else print(`Initialized swarm DB at ${dbPath}\nTasks: ${JSON.stringify(status.tasks)}`);
      return;
    }
    if (command === "pause") {
      const reason = positional.slice(1).join(" ") || "paused by operator";
      controller.setState("pause", reason);
      print(`Swarm paused: ${reason}`);
      return;
    }
    if (command === "resume") {
      controller.setState("resume");
      print("Swarm resumed.");
      return;
    }
    if (command === "status") {
      const status = controller.getStatus();
      if (flags.json) return print(status);
      print(
        [
          `State: ${status.state}${status.pause_reason ? ` (${status.pause_reason})` : ""}`,
          `Circuit breaker: ${status.circuit_open ? "OPEN" : "closed"}; last check: ${status.last_circuit_check || "never"}`,
          `Tasks: ${Object.entries(status.tasks).map(([k, v]) => `${k}=${v}`).join(", ") || "none"}`,
          `Running workers: ${status.running_workers.length}`,
          ...status.running_workers.map((w) => `  - ${w.id} ${w.agent} ${w.model} task=${w.task_id} pid=${w.pid || "?"} session=${w.session_id || "?"}`),
          `Coverage: ${status.coverage_total} rows — ${Object.entries(status.coverage).map(([k, v]) => `${k}=${v}`).join(", ") || "none"}`,
          `Live-test gate: ${status.live_gate}`,
          `Controller log: ${logPathFor(root)}`,
        ].join("\n"),
      );
      return;
    }
    if (command === "tasks") {
      const tasks = controller.store.listTasks({ status: typeof flags.status === "string" ? flags.status : undefined });
      if (flags.json) return print({ tasks });
      for (const task of tasks) {
        print(
          `${task.id.padEnd(14)} ${task.status.padEnd(9)} p${task.priority} ${task.track} fail=${task.failure_count}/${task.max_attempts} ${task.title}${task.blocked_reason ? ` [${task.blocked_reason}]` : ""}`,
        );
      }
      return;
    }
    if (command === "rca") {
      const taskId = positional[1];
      if (!taskId || !flags["root-cause"] || !flags.approach) {
        throw new Error("Usage: rca <taskId> --root-cause <text> --approach <different approach>");
      }
      controller.store.updateTask(taskId, {
        rca: String(flags["root-cause"]),
        approach: String(flags.approach),
      });
      controller.store.audit("operator", "rca_recorded", taskId, `${flags["root-cause"]} | approach=${flags.approach}`);
      print(`Recorded root-cause and new approach for ${taskId}.`);
      return;
    }
    if (command === "task-note") {
      const taskId = positional[1];
      if (!taskId || !flags.decision) throw new Error("Usage: task-note <taskId> --decision ... [--rationale ...]");
      controller.addDecision(taskId, "operator", String(flags.decision), String(flags.rationale || ""));
      print(`Decision recorded for ${taskId}.`);
      return;
    }
    if (command === "agents") {
      const workers = controller.store.listWorkers();
      const payload = {
        agents: Object.values(AGENTS),
        workers,
      };
      if (flags.json) return print(payload);
      for (const agent of Object.values(AGENTS)) {
        print(
          `${agent.name.padEnd(16)} ${agent.writesCode ? "writes" : "read-only"} ${agent.model.padEnd(28)} ${agent.job}`,
        );
      }
      print("");
      print(`Running workers: ${controller.runningWorkers().length}; total recorded workers: ${workers.length}`);
      return;
    }
    if (command === "audit") {
      const trail = controller.auditTrail(Number(flags.limit || 100));
      if (flags.json) return print(trail);
      print("Audit log:");
      for (const entry of trail.audit) {
        print(`  ${entry.created_at} ${entry.actor} ${entry.event_type}${entry.task_id ? ` ${entry.task_id}` : ""} ${entry.detail || ""}`);
      }
      print("Decisions:");
      for (const d of trail.decisions) print(`  ${d.created_at} ${d.role} ${d.task_id || "*"}: ${d.decision} — ${d.rationale || ""}`);
      print("Evidence:");
      for (const e of trail.evidence) {
        print(`  #${e.id} ${e.status} ${e.type} ${e.resource} ${e.test_id} commit=${e.commit_sha || "?"} reviewer=${e.reviewer_model || "-"}`);
      }
      return;
    }
    if (command === "coverage") {
      if (flags.generate) {
        const summary = await generateCoverage(controller, { repoRoot: REPO_ROOT });
        if (flags.json) {
          const rows = controller.store.listCoverage();
          return print({ summary, coverage: summarizeCoverage(rows), rows });
        }
        print(`Coverage generated: inserted=${summary.inserted} preserved=${summary.preserved} stale=${summary.stale} fingerprint=${summary.fingerprint}`);
      }
      const rows = controller.store.listCoverage();
      if (flags.json) return print({ summary: summarizeCoverage(rows), rows });
      print(coverageText(rows));
      return;
    }
    if (command === "integrate") {
      const taskId = positional[1];
      if (!taskId) throw new Error("Usage: integrate <taskId> [--worker <workerId>] [--message <text>]");
      const result = controller.integrateTask(taskId, {
        workerId: typeof flags.worker === "string" ? flags.worker : undefined,
        message: typeof flags.message === "string" ? flags.message : undefined,
      });
      print(result);
      return;
    }
    if (command === "reconcile") {
      const result = await reconcile(controller, { liveReadOnly: Boolean(flags["live-readonly"]) });
      if (flags.json) return print(result);
      print(result.summary);
      return;
    }
    if (command === "report") {
      writeHumanChecklist(controller);
      const out = generateReport(controller);
      if (flags.json) return print({ path: out.path, readiness: out.readiness });
      print(`Report written: ${out.path}`);
      print(`Human checklist written: ${PATHS.humanChecklist}`);
      print(readinessText(out.readiness));
      return;
    }
    if (command === "costs") {
      const usage = controller.store.listUsage();
      const totals = usage.reduce(
        (acc, row) => {
          acc.tokens_in += row.tokens_in;
          acc.tokens_out += row.tokens_out;
          acc.cost_usd += row.cost_usd;
          acc.estimated = acc.estimated || Boolean(row.estimated);
          return acc;
        },
        { tokens_in: 0, tokens_out: 0, cost_usd: 0, estimated: false },
      );
      const byModel = {};
      for (const row of usage) {
        const key = `${row.agent}:${row.model}`;
        byModel[key] = (byModel[key] || 0) + row.tokens_in + row.tokens_out;
      }
      const payload = { totals, byModel, records: usage.length };
      if (flags.json) return print(payload);
      print(
        [
          `Usage records: ${usage.length}`,
          `Tokens in: ${totals.tokens_in} (estimated=${totals.estimated})`,
          `Tokens out: ${totals.tokens_out}`,
          `Cost USD: ${totals.cost_usd.toFixed(2)}`,
          ...Object.entries(byModel).map(([k, v]) => `  ${k}: ${v} tokens`),
        ].join("\n"),
      );
      return;
    }
    if (command === "readiness") {
      const readiness = calculateReadiness(controller);
      if (flags.json) return print(readiness);
      print(readinessText(readiness));
      return;
    }
    throw new Error(`Unknown command: ${command}. Run help.`);
  } finally {
    controller.close();
  }
}

main().catch((error) => {
  console.error(`Error: ${error?.message || error}`);
  process.exit(1);
});
