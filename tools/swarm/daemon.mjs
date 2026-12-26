import { existsSync } from "node:fs";
import path from "node:path";
import { PATHS, REPO_ROOT } from "./config.mjs";
import { SwarmController } from "./controller.mjs";
import { generateCoverage } from "./coverage.mjs";
import { startDashboard } from "./dashboard.mjs";
import { finishInterruptedCleanup } from "./live-gate.mjs";
import { finalizeOpencodeWorker, prepareWorkerWorktree, startOpencodeWorker } from "./worker-runner.mjs";

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function main() {
  const root = process.env.CC_SWARM_ROOT?.trim() || PATHS.root;
  const dbPath = process.env.CC_SWARM_DB_PATH?.trim() || path.join(root, "swarm.db");
  const controller = new SwarmController({ root, dbPath, repoRoot: REPO_ROOT });
  controller.store.audit("daemon", "daemon_started", null, `pid=${process.pid}`);

  // Startup cleanup must finish before anything else.
  const pendingCleanup = controller.store
    .db.prepare("select count(*) as count from restore_journal where status = 'pending'")
    .get().count;
  if (pendingCleanup > 0) {
    const result = await finishInterruptedCleanup(controller, {});
    controller.store.audit("daemon", "cleanup_required", null, JSON.stringify(result));
    controller.setState("pause", "pending restore journal cleanup must finish before work");
  } else {
    await generateCoverage(controller, { repoRoot: REPO_ROOT });
  }

  let dashboard = null;
  if (process.env.CC_SWARM_NO_DASHBOARD !== "1") {
    try {
      dashboard = await startDashboard({
        port: Number(process.env.CC_SWARM_DASHBOARD_PORT || 3199),
        host: "127.0.0.1",
        root,
        dbPath,
      });
      controller.store.audit("daemon", "dashboard_started", null, `127.0.0.1:${dashboard.port}`);
    } catch (error) {
      controller.store.audit("daemon", "dashboard_failed", null, String(error?.message || error));
    }
  }

  const active = new Map();
  let stopping = false;
  let lastCircuit = 0;
  const onSignal = () => {
    stopping = true;
  };
  process.on("SIGTERM", onSignal);
  process.on("SIGINT", onSignal);

  try {
    while (!stopping) {
      const now = Date.now();
      const recovered = controller.recoverExpired(now);
      if (recovered.length) {
        controller.store.audit("daemon", "leases_recovered", null, JSON.stringify(recovered));
      }
      if (process.env.CC_SWARM_SKIP_CIRCUIT_CHECK !== "1" && now - lastCircuit > 60_000) {
        await controller.checkCircuitBreaker({ now });
        lastCircuit = now;
      }
      if (controller.getState() === "active") {
        while (active.size < controller.limits.maxWorkers) {
          const workerId = `w_${now}_${Math.random().toString(36).slice(2, 8)}`;
          const claim = controller.claimNext({ workerId });
          if (!claim) break;
          let prep;
          try {
            prep = prepareWorkerWorktree(controller, claim.task, workerId);
          } catch (error) {
            controller.failAttempt(workerId, `worktree setup failed: ${error.message}`);
            continue;
          }
          const prompt = controller.workerPrompt({
            task: claim.task,
            agent: claim.agent,
            decisions: controller.store
              .listDecisions()
              .filter((d) => !d.task_id || d.task_id === claim.task.id)
              .slice(-10),
            relevantFiles: claim.task.write_scope,
            worktree: prep.worktree,
          });
          const worker = startOpencodeWorker({
            controller,
            workerId,
            task: claim.task,
            agent: claim.agent,
            model: claim.model,
            prompt,
            cwd: prep.worktree,
            worktree: prep.worktree,
            branch: prep.branch,
            port: prep.port,
          });
          controller.store.audit("daemon", "worker_spawned", claim.task.id, `worker=${workerId} pid=${worker.pid}`);
          const entry = { workerId, claim, prep, worker };
          active.set(workerId, entry);
          worker.result.then(async (result) => {
            try {
              await finalizeOpencodeWorker(controller, workerId, claim.task, result, {
                tokenLimit: claim.task.token_limit,
              });
              if (prep.port) controller.releasePort(prep.port);
            } catch (error) {
              controller.store.audit("daemon", "finalize_failed", claim.task.id, String(error?.message || error));
            } finally {
              active.delete(workerId);
            }
          });
        }
      }
      controller.store.setMeta("cycles", String(Number(controller.store.getMeta("cycles") || 0) + 1));
      await sleep(Number(process.env.CC_SWARM_CYCLE_MS || 1000));
    }
  } finally {
    for (const entry of active.values()) {
      try {
        entry.worker.kill("daemon_stop");
      } catch {
        // ignore
      }
    }
    if (dashboard?.server) await new Promise((resolve) => dashboard.server.close(resolve));
    controller.store.audit("daemon", "daemon_stopped", null, `pid=${process.pid}`);
    controller.close();
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((error) => {
    console.error(String(error?.stack || error));
    process.exit(1);
  });
}
