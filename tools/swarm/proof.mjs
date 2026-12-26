#!/usr/bin/env node
// Real parallelism + kill/recover lease proof. Runs three actual `opencode run`
// workers at once, kills one mid-task, lets its lease expire, recovers the task,
// and re-runs it to completion. Writes evidence under cc-swarm/evidence/.
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { PATHS, REPO_ROOT } from "./config.mjs";
import { SwarmController } from "./controller.mjs";
import { startOpencodeWorker } from "./worker-runner.mjs";

const ROOT = process.env.CC_SWARM_PROOF_ROOT || path.join(PATHS.root, "proof");
const DB = path.join(ROOT, "swarm.db");
const LEASE_TTL_MS = Number(process.env.CC_SWARM_PROOF_LEASE_MS || 8000);
const SLEEP_SEC = Number(process.env.CC_SWARM_PROOF_SLEEP_SEC || 14);

function task(id, sleepSec) {
  return {
    id,
    title: `Parallel proof worker ${id}`,
    description: `Use the shell tool to run exactly one command: \`sleep ${sleepSec}\`. After it returns, reply with exactly PROOF_${id}_DONE and nothing else. Do not edit any files.`,
    track: "PROOF",
    priority: 1,
    kind: "proof",
    write_scope: [],
    resources: [],
    author_model: "litellm/DeepSeek-V4.1-Flash",
    reviewer_model: "litellm/GLM-5.3",
    max_attempts: 3,
    steps_limit: 10,
  };
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function main() {
  mkdirSync(ROOT, { recursive: true });
  mkdirSync(PATHS.evidence, { recursive: true });
  mkdirSync(PATHS.logs, { recursive: true });
  const controller = new SwarmController({
    root: ROOT,
    dbPath: DB,
    repoRoot: REPO_ROOT,
    seed: false,
    limits: { leaseTtlMs: LEASE_TTL_MS, maxWorkers: 3, maxWriters: 2 },
  });
  controller.setState("start");

  for (const id of ["P1", "P2", "P3"]) {
    controller.addTask(task(id, SLEEP_SEC));
  }

  const runs = [];
  for (const id of ["P1", "P2", "P3"]) {
    const workerId = `proof_${id}`;
    controller.registerWorker({ id: workerId, agent: "cc-qa", model: "litellm/DeepSeek-V4.1-Flash" });
    const claim = controller.claimNext({ workerId, agent: "cc-qa" });
    if (!claim) throw new Error(`failed to claim ${id}`);
    const prompt = controller.workerPrompt({
      task: claim.task,
      agent: "cc-qa",
      decisions: [],
      relevantFiles: [],
      worktree: null,
    });
    const worker = startOpencodeWorker({
      controller,
      workerId,
      task: claim.task,
      agent: "cc-qa",
      model: claim.model,
      prompt: `${prompt}\nAlso obey the task description exactly: run the sleep command once, then reply with the exact token.`,
      cwd: REPO_ROOT,
      worktree: null,
      branch: null,
      port: null,
      logPath: path.join(PATHS.logs, `proof-${id}.log`),
      timeoutMs: 120_000,
      heartbeatMs: 1000,
    });
    const startedAt = new Date().toISOString();
    runs.push({ id, workerId, claim, worker, startedAt });
    console.log(`started ${id} pid=${worker.pid}`);
  }

  // Let all three overlap, then kill P2's process group mid-task.
  await sleep(4000);
  const victim = runs.find((r) => r.id === "P2");
  const killAt = new Date().toISOString();
  // Stop its heartbeat and kill the process group, without calling finalize
  // (simulating a hard crash where the controller never learns the outcome).
  victim.worker.kill("proof_kill");
  console.log(`killed P2 pid=${victim.worker.pid} at ${killAt}`);

  // Wait for lease expiry on P2 without calling finalize (simulates a hard kill).
  const expiredAt = new Date(Date.now() + LEASE_TTL_MS + 1500).toISOString();
  await sleep(LEASE_TTL_MS + 1500);
  const recovered = controller.recoverExpired();
  console.log(`recovered=${JSON.stringify(recovered.map((r) => ({ task: r.taskId, status: r.nextStatus })))}`);

  // Re-run the recovered task with a new worker.
  const retryWorkerId = "proof_P2_retry";
  controller.registerWorker({ id: retryWorkerId, agent: "cc-qa", model: "litellm/DeepSeek-V4.1-Flash" });
  const retryClaim = controller.claimNext({ workerId: retryWorkerId, agent: "cc-qa" });
  if (!retryClaim || retryClaim.task.id !== "P2") {
    throw new Error(`expected to reclaim P2, got ${retryClaim?.task?.id}`);
  }
  const retryPrompt = controller.workerPrompt({
    task: retryClaim.task,
    agent: "cc-qa",
    decisions: [],
    relevantFiles: [],
    worktree: null,
  });
  const retryWorker = startOpencodeWorker({
    controller,
    workerId: retryWorkerId,
    task: retryClaim.task,
    agent: "cc-qa",
    model: retryClaim.model,
    prompt: `${retryPrompt}\nAlso obey the task description exactly: run the sleep command once, then reply with the exact token.`,
    cwd: REPO_ROOT,
    worktree: null,
    branch: null,
    port: null,
    logPath: path.join(PATHS.logs, "proof-P2-retry.log"),
    timeoutMs: 120_000,
    heartbeatMs: 1000,
  });
  const retryStartedAt = new Date().toISOString();
  console.log(`restarted P2 pid=${retryWorker.pid}`);

  const results = await Promise.all(
    runs.map(async (run) => {
      if (run.id === "P2") {
        // Do not finalize the killed worker; its attempt is recovered above.
        return {
          id: run.id,
          workerId: run.workerId,
          pid: run.worker.pid,
          sessionId: run.worker.getSessionId(),
          startedAt: run.startedAt,
          killedAt: killAt,
          recovered: true,
        };
      }
      const result = await run.worker.result;
      const taskRow = controller.submitForReview(run.workerId, {
        summary: result.text.slice(0, 1000),
        sessionId: result.sessionId,
      });
      return {
        id: run.id,
        workerId: run.workerId,
        pid: run.worker.pid,
        sessionId: result.sessionId,
        startedAt: run.startedAt,
        endedAt: new Date().toISOString(),
        exitCode: result.code,
        text: result.text.slice(0, 120),
        status: taskRow?.status,
      };
    }),
  );
  const retryResult = await retryWorker.result;
  const retrySummary = retryWorker.getSessionId() || retryResult.sessionId;
  const retryOutcome = controller.submitForReview(retryWorkerId, {
    summary: retryResult.text.slice(0, 1000),
    sessionId: retryResult.sessionId,
  });
  const retryEndedAt = new Date().toISOString();

  const proof = {
    generated_at: new Date().toISOString(),
    repo_root: REPO_ROOT,
    lease_ttl_ms: LEASE_TTL_MS,
    sleep_sec: SLEEP_SEC,
    workers: results,
    killed_worker: {
      id: "P2",
      pid: victim.worker.pid,
      sessionId: victim.worker.getSessionId(),
      killed_at: killAt,
      lease_expired_after: expiredAt,
      recovered,
    },
    retry: {
      workerId: retryWorkerId,
      pid: retryWorker.pid,
      sessionId: retrySummary,
      startedAt: retryStartedAt,
      endedAt: retryEndedAt,
      exitCode: retryResult.code,
      text: retryResult.text.slice(0, 120),
      status: retryOutcome?.status,
      attempts: controller.store.listAttempts("P2").map((a) => ({
        attempt_no: a.attempt_no,
        worker_id: a.worker_id,
        status: a.status,
        session_id: a.session_id,
        pid: a.pid,
      })),
    },
    db: DB,
    checks: {
      three_workers_started_overlapping:
        results.length === 3 &&
        results.every((r) => r.pid && r.sessionId) &&
        results.every((r) => Date.parse(r.startedAt) < Date.parse(killAt)),
      killed_worker_has_pid_and_session: Boolean(victim.worker.pid && victim.worker.getSessionId()),
      lease_expired_and_recovered: recovered.some((r) => r.taskId === "P2" && r.nextStatus === "queued"),
      retry_completed: retryOutcome?.status === "review",
      retry_used_new_session: Boolean(retrySummary) && retrySummary !== victim.worker.getSessionId(),
    },
  };
  const evidencePath = path.join(PATHS.evidence, "parallelism-proof.json");
  writeFileSync(evidencePath, JSON.stringify(proof, null, 2));
  console.log(`evidence=${evidencePath}`);
  console.log(JSON.stringify(proof.checks, null, 2));
  controller.setState("stop");
  controller.close();
  const allOk = Object.values(proof.checks).every(Boolean);
  if (!allOk) process.exitCode = 1;
}

main().catch((error) => {
  console.error(error?.stack || error);
  process.exit(1);
});
