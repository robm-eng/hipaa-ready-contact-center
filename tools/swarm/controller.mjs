import { mkdirSync } from "node:fs";
import path from "node:path";
import {
  AGENTS,
  ALLOWED_PORT_RANGE,
  DEFAULT_LIMITS,
  HOT_FILES,
  PATHS,
  PROTECTED_PORTS,
  assertAllowedModel,
  pickReviewerModel,
  sanitizedWorkerEnv,
} from "./config.mjs";
import { BACKLOG } from "./backlog.mjs";
import { integrateTask as integrateTaskBranch } from "./integrate.mjs";
import { readLiveGate } from "./live-gate.mjs";
import { SwarmStore, nowIso } from "./store.mjs";

function json(value) {
  return JSON.stringify(value ?? []);
}

export function deriveLocks(task) {
  const resources = new Set();
  for (const file of task.write_scope ?? []) {
    if (file) resources.add(`file:${file}`);
  }
  for (const resource of task.resources ?? []) {
    if (!resource) continue;
    resources.add(`resource:${resource}`);
  }
  // Hot files are exclusive even if a task only lists one in resources.
  for (const hot of HOT_FILES) {
    if ((task.resources ?? []).some((r) => r === hot || String(r).includes(hot))) {
      resources.add(`file:${hot}`);
    }
  }
  return [...resources].sort();
}

export class SwarmController {
  constructor(options = {}) {
    this.root = options.root || PATHS.root;
    this.repoRoot = options.repoRoot;
    if (!options.readOnly) {
      mkdirSync(this.root, { recursive: true });
      mkdirSync(path.join(this.root, "logs"), { recursive: true });
      mkdirSync(path.join(this.root, "evidence"), { recursive: true });
      mkdirSync(path.join(this.root, "reports"), { recursive: true });
      mkdirSync(path.join(this.root, "worktrees"), { recursive: true });
    }
    this.store = new SwarmStore(options.dbPath || path.join(this.root, "swarm.db"), options);
    this.now = options.now || (() => Date.now());
    this.limits = { ...DEFAULT_LIMITS, ...(options.limits || {}) };
    if (process.env.CC_SWARM_LEASE_TTL_MS) {
      this.limits.leaseTtlMs = Number(process.env.CC_SWARM_LEASE_TTL_MS);
    }
    if (process.env.CC_SWARM_MAX_WORKERS) {
      this.limits.maxWorkers = Number(process.env.CC_SWARM_MAX_WORKERS);
    }
    if (options.seed !== false && !options.readOnly) this.ensureBacklog();
  }

  close() {
    this.store.close();
  }

  ensureBacklog() {
    const existing = new Set(this.store.listTasks().map((task) => task.id));
    for (const task of BACKLOG) {
      if (existing.has(task.id)) continue;
      this.store.insertTask(task);
    }
  }

  addTask(task) {
    if (!task.id) throw new Error("task id required");
    if (task.author_model) assertAllowedModel(task.author_model);
    if (task.reviewer_model) assertAllowedModel(task.reviewer_model);
    this.store.insertTask(task);
    this.store.audit("controller", "task_added", task.id, task.title || "");
    return this.store.getTask(task.id);
  }

  addDependency(taskId, dependsOn) {
    this.store.addDependency(taskId, dependsOn);
    this.store.audit("controller", "dependency_added", taskId, dependsOn);
  }

  registerWorker({ id, agent, model, kind = "worker" }) {
    if (!id) throw new Error("worker id required");
    const definition = AGENTS[agent];
    if (!definition) throw new Error(`Unknown swarm agent: ${agent}`);
    const chosenModel = model || definition.model;
    assertAllowedModel(chosenModel);
    const existing = this.store.getWorker(id);
    if (!existing) {
      this.store.db
        .prepare(
          `insert into workers (id, agent, model, kind, is_writer, status, last_heartbeat_at)
           values (?, ?, ?, ?, ?, 'idle', ?)`,
        )
        .run(id, agent, chosenModel, kind, definition.writesCode ? 1 : 0, nowIso(this.now()));
    } else {
      this.store.db
        .prepare("update workers set agent = ?, model = ?, kind = ?, is_writer = ? where id = ?")
        .run(agent, chosenModel, kind, definition.writesCode ? 1 : 0, id);
    }
    return this.store.getWorker(id);
  }

  getState() {
    return this.store.getMeta("state") || "active";
  }

  pausedTracks() {
    const raw = this.store.getMeta("paused_tracks");
    if (!raw) return [];
    try {
      const parsed = JSON.parse(raw);
      return Array.isArray(parsed) ? parsed : [];
    } catch {
      return [];
    }
  }

  pauseTrack(track, reason = "paused by operator") {
    const key = String(track || "").toUpperCase();
    if (!key) throw new Error("track required");
    const paused = new Set(this.pausedTracks());
    paused.add(key);
    this.store.setMeta("paused_tracks", JSON.stringify([...paused]));
    this.store.setMeta(`pause_reason_${key}`, reason);
    this.store.audit("operator", "track_paused", null, `${key}: ${reason}`);
    return [...paused];
  }

  resumeTrack(track, reason = "") {
    const key = String(track || "").toUpperCase();
    const paused = new Set(this.pausedTracks());
    paused.delete(key);
    this.store.setMeta("paused_tracks", JSON.stringify([...paused]));
    this.store.setMeta(`pause_reason_${key}`, "");
    this.store.audit("operator", "track_resumed", null, `${key}: ${reason}`);
    return [...paused];
  }

  getTask(taskId) {
    return this.store.getTask(taskId);
  }

  setState(action, reason = "") {
    if (!["start", "stop", "pause", "resume"].includes(action)) {
      throw new Error(`Unknown state action: ${action}`);
    }
    let next = "active";
    if (action === "pause") next = "paused";
    if (action === "stop") next = "stopped";
    if (action === "start" || action === "resume") next = "active";
    this.store.setMeta("state", next);
    this.store.setMeta("pause_reason", next === "paused" ? reason || "paused by operator" : "");
    this.store.audit("operator", `swarm_${action}`, null, reason || "");
    return next;
  }

  runningWorkers(now = this.now()) {
    const iso = nowIso(now);
    return this.store
      .db.prepare(
        `select w.* from workers w
         left join leases l on l.worker_id = w.id and l.status = 'active'
         where w.status = 'running' and (l.expires_at is null or l.expires_at > ?)`,
      )
      .all(iso);
  }

  pendingLocks(needed, now = this.now()) {
    if (needed.length === 0) return [];
    const iso = nowIso(now);
    const placeholders = needed.map(() => "?").join(",");
    return this.store.db
      .prepare(`select resource, worker_id, task_id from locks where resource in (${placeholders}) and expires_at > ?`)
      .all(...needed, iso);
  }

  claimNext({ workerId, agent, agentForTask = null, now = this.now() } = {}) {
    if (!workerId) throw new Error("workerId required");
    if (agent && !AGENTS[agent]) throw new Error(`Unknown swarm agent: ${agent}`);
    if (this.getState() !== "active") return null;

    return this.store.tx(() => {
      // Re-check inside the immediate transaction.
      if (this.getState() !== "active") return null;
      this.recoverExpiredInTx(now);
      const running = this.runningWorkers(now);
      if (running.length >= this.limits.maxWorkers) return null;
      const runningWriters = running.filter((worker) => Boolean(worker.is_writer)).length;
      const pausedTracks = new Set(this.pausedTracks());
      const tasks = this.store.db
        .prepare("select * from tasks where status = 'queued' order by priority asc, created_at asc, id asc")
        .all()
        .map((row) => this.store.shapeTask(row));

      for (const task of tasks) {
        // Tracks can be paused independently by the operator (for example,
        // Track C UI waits for a redesign branch to merge).
        if (pausedTracks.has(String(task.track || "").toUpperCase())) continue;
        if (task.failure_count >= task.max_attempts) {
          this.store.updateTask(task.id, { status: "blocked", blocked_reason: "max attempts exhausted" });
          continue;
        }
        const deps = task.dependencies;
        if (deps.length > 0) {
          const placeholders = deps.map(() => "?").join(",");
          const passed = this.store.db
            .prepare(`select count(*) as count from tasks where id in (${placeholders}) and status = 'passed'`)
            .get(...deps).count;
          if (passed !== deps.length) continue;
        }
        if (task.failure_count >= 2) {
          if (!task.rca || !task.approach) continue;
          const last = this.store.db
            .prepare("select approach from attempts where task_id = ? order by id desc limit 1")
            .get(task.id);
          if (last?.approach && last.approach === task.approach) continue;
        }
        const isWriter = (task.write_scope?.length ?? 0) > 0;
        if (isWriter && runningWriters >= this.limits.maxWriters) continue;
        const needed = deriveLocks(task);
        if (this.pendingLocks(needed, now).length > 0) continue;

        const chosenAgent = agent || (agentForTask ? agentForTask(task) : task.track === "C" ? "cc-frontend" : "cc-backend");
        const definition = AGENTS[chosenAgent];
        if (!definition) throw new Error(`Unknown swarm agent: ${chosenAgent}`);
        const existingWorker = this.store.getWorker(workerId);
        const model = agent ? existingWorker?.model || definition.model : definition.model;
        const iso = nowIso(now);
        assertAllowedModel(model);
        if (!existingWorker) {
          this.store.db
            .prepare(
              `insert into workers (id, agent, model, kind, is_writer, status, task_id, started_at, last_heartbeat_at)
               values (?, ?, ?, 'worker', ?, 'running', ?, ?, ?)`,
            )
            .run(workerId, chosenAgent, model, isWriter ? 1 : 0, task.id, iso, iso);
        } else {
          this.store.db
            .prepare(
              `update workers set agent = ?, model = ?, status = 'running', task_id = ?, is_writer = ?,
                 started_at = ?, ended_at = null, last_heartbeat_at = ?, error_text = null
               where id = ?`,
            )
            .run(chosenAgent, model, task.id, isWriter ? 1 : 0, iso, iso, workerId);
        }
        const attemptNo = task.failure_count + 1;
        const attemptResult = this.store.db
          .prepare(
            `insert into attempts (task_id, attempt_no, worker_id, agent, model, status, started_at, approach)
             values (?, ?, ?, ?, ?, 'running', ?, ?)`,
          )
          .run(task.id, attemptNo, workerId, chosenAgent, model, iso, task.approach ?? null);
        const attemptId = Number(attemptResult.lastInsertRowid);
        const leaseId = `lease_${workerId}_${attemptId}`;
        const expires = nowIso(now + this.limits.leaseTtlMs);
        this.store.db
          .prepare(
            `insert into leases (id, task_id, worker_id, attempt_id, acquired_at, heartbeat_at, expires_at, status)
             values (?, ?, ?, ?, ?, ?, ?, 'active')`,
          )
          .run(leaseId, task.id, workerId, attemptId, iso, iso, expires);
        for (const resource of needed) {
          this.store.db
            .prepare(
              `insert into locks (resource, task_id, worker_id, mode, acquired_at, expires_at)
               values (?, ?, ?, 'exclusive', ?, ?)`,
            )
            .run(resource, task.id, workerId, iso, expires);
        }
        this.store.updateTask(task.id, { status: "running", blocked_reason: null });
        this.store.audit(chosenAgent, "task_claimed", task.id, `worker=${workerId} attempt=${attemptNo}`);
        return {
          task: this.store.getTask(task.id),
          attemptId,
          attemptNo,
          leaseId,
          locks: needed,
          isWriter,
          worker: this.store.getWorker(workerId),
          model,
          agent: chosenAgent,
        };
      }
      return null;
    });
  }

  heartbeat(workerId, now = this.now()) {
    const iso = nowIso(now);
    const expires = nowIso(now + this.limits.leaseTtlMs);
    this.store.tx(() => {
      this.store.db
        .prepare("update workers set last_heartbeat_at = ? where id = ? and status = 'running'")
        .run(iso, workerId);
      this.store.db
        .prepare("update leases set heartbeat_at = ?, expires_at = ? where worker_id = ? and status = 'active'")
        .run(iso, expires, workerId);
      this.store.db
        .prepare("update locks set expires_at = ? where worker_id = ?")
        .run(expires, workerId);
    });
    return { workerId, heartbeatAt: iso, expiresAt: expires };
  }

  attachWorkerProcess(workerId, patch = {}) {
    const worker = this.store.getWorker(workerId);
    if (!worker) throw new Error(`Unknown worker: ${workerId}`);
    const attempt = this.store.db
      .prepare("select * from attempts where worker_id = ? and status = 'running' order by id desc limit 1")
      .get(workerId);
    const columns = ["pid", "session_id", "log_path", "worktree", "branch", "port"];
    const updates = [];
    const values = [];
    for (const key of columns) {
      if (patch[key] !== undefined) {
        if (key === "pid" || key === "port") {
          updates.push(`${key} = ?`);
          values.push(patch[key]);
        } else {
          updates.push(`${key} = ?`);
          values.push(patch[key]);
        }
      }
    }
    if (updates.length === 0) return attempt;
    if (attempt) {
      this.store.db
        .prepare(`update attempts set ${updates.join(", ")} where id = ?`)
        .run(...values, attempt.id);
    }
    const workerUpdates = [];
    const workerValues = [];
    if (patch.pid !== undefined) {
      workerUpdates.push("pid = ?");
      workerValues.push(patch.pid);
    }
    if (patch.session_id !== undefined) {
      workerUpdates.push("session_id = ?");
      workerValues.push(patch.session_id);
    }
    if (patch.current_action !== undefined) {
      workerUpdates.push("current_action = ?");
      workerValues.push(patch.current_action);
    }
    if (workerUpdates.length) {
      this.store.db
        .prepare(`update workers set ${workerUpdates.join(", ")} where id = ?`)
        .run(...workerValues, workerId);
    }
    return attempt ? this.store.db.prepare("select * from attempts where id = ?").get(attempt.id) : null;
  }

  recoverExpired(now = this.now()) {
    return this.store.tx(() => this.recoverExpiredInTx(now));
  }

  recoverExpiredInTx(now = this.now()) {
    const iso = nowIso(now);
    const expired = this.store.db
      .prepare("select * from leases where status = 'active' and expires_at <= ?")
      .all(iso);
    const recovered = [];
    for (const lease of expired) {
      const attempt = lease.attempt_id
        ? this.store.db.prepare("select * from attempts where id = ?").get(lease.attempt_id)
        : null;
      const worker = this.store.getWorker(lease.worker_id);
      const task = this.store.getTask(lease.task_id);
      this.store.db
        .prepare("update leases set status = 'expired' where id = ?")
        .run(lease.id);
      this.store.db
        .prepare(
          `update workers set status = 'dead', ended_at = ?, current_action = 'lease_expired', error_text = ?
           where id = ?`,
        )
        .run(iso, "lease expired", lease.worker_id);
      this.store.db.prepare("delete from locks where worker_id = ?").run(lease.worker_id);
      if (attempt && attempt.status === "running") {
        this.store.db
          .prepare(
            `update attempts set status = 'lease_expired', ended_at = ?, error_text = 'lease expired'
             where id = ?`,
          )
          .run(iso, attempt.id);
      }
      if (task && task.status === "running") {
        const failures = task.failure_count + 1;
        const blocked = failures >= task.max_attempts;
        this.store.updateTask(task.id, {
          failure_count: failures,
          status: blocked ? "blocked" : "queued",
          blocked_reason: blocked ? "lease expired after maximum attempts" : null,
          requires_rca: failures >= 2 ? 1 : 0,
        });
        this.store.audit("controller", "lease_expired_recovered", task.id, `worker=${lease.worker_id}`);
        recovered.push({
          taskId: task.id,
          workerId: lease.worker_id,
          priorWorker: worker?.agent,
          attemptId: attempt?.id,
          failures,
          nextStatus: blocked ? "blocked" : "queued",
          expiredAt: iso,
        });
      } else {
        this.store.audit("controller", "lease_expired", task?.id ?? null, `worker=${lease.worker_id}`);
      }
    }
    return recovered;
  }

  recordUsage(workerId, usage = {}) {
    const worker = this.store.getWorker(workerId);
    if (!worker) throw new Error(`Unknown worker: ${workerId}`);
    const attempt = this.store.db
      .prepare("select * from attempts where worker_id = ? order by id desc limit 1")
      .get(workerId);
    this.store.db
      .prepare(
        `insert into usage (task_id, worker_id, attempt_id, agent, model, tokens_in, tokens_out, cost_usd, estimated, recorded_at)
         values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        worker.task_id ?? null,
        workerId,
        attempt?.id ?? null,
        worker.agent,
        worker.model,
        Math.max(0, Math.round(usage.tokensIn ?? 0)),
        Math.max(0, Math.round(usage.tokensOut ?? 0)),
        Number(usage.costUsd ?? 0),
        usage.estimated === false ? 0 : 1,
        nowIso(this.now()),
      );
    if (attempt) {
      this.store.db
        .prepare("update attempts set tokens_in = tokens_in + ?, tokens_out = tokens_out + ?, cost_usd = cost_usd + ? where id = ?")
        .run(
          Math.max(0, Math.round(usage.tokensIn ?? 0)),
          Math.max(0, Math.round(usage.tokensOut ?? 0)),
          Number(usage.costUsd ?? 0),
          attempt.id,
        );
    }
  }

  submitForReview(workerId, { summary = "", sessionId = null } = {}) {
    return this.store.tx(() => {
      const worker = this.store.getWorker(workerId);
      if (!worker) throw new Error(`Unknown worker: ${workerId}`);
      const attempt = this.store.db
        .prepare("select * from attempts where worker_id = ? order by id desc limit 1")
        .get(workerId);
      const task = worker.task_id ? this.store.getTask(worker.task_id) : null;
      const iso = nowIso(this.now());
      if (attempt) {
        this.store.db
          .prepare(
            `update attempts set status = 'submitted', ended_at = ?, result_summary = ?, session_id = coalesce(?, session_id)
             where id = ?`,
          )
          .run(iso, summary, sessionId, attempt.id);
      }
      this.store.db
        .prepare("update workers set status = 'idle', ended_at = ?, current_action = 'submitted', task_id = null where id = ?")
        .run(iso, workerId);
      this.store.db
        .prepare("update leases set status = 'released' where worker_id = ? and status = 'active'")
        .run(workerId);
      this.store.db.prepare("delete from locks where worker_id = ?").run(workerId);
      if (task && task.status === "running") {
        this.store.updateTask(task.id, { status: "review" });
        this.store.audit(worker.agent, "task_submitted_for_review", task.id, summary ? String(summary).slice(0, 500) : "");
      }
      return task ? this.store.getTask(task.id) : null;
    });
  }

  failAttempt(workerId, reason = "worker failed", { exitCode = 1 } = {}) {
    return this.store.tx(() => {
      const worker = this.store.getWorker(workerId);
      if (!worker) throw new Error(`Unknown worker: ${workerId}`);
      const attempt = this.store.db
        .prepare("select * from attempts where worker_id = ? order by id desc limit 1")
        .get(workerId);
      const task = worker.task_id ? this.store.getTask(worker.task_id) : null;
      const iso = nowIso(this.now());
      if (attempt && attempt.status === "running") {
        this.store.db
          .prepare("update attempts set status = 'failed', ended_at = ?, error_text = ? where id = ?")
          .run(iso, String(reason).slice(0, 1000), attempt.id);
      }
      this.store.db
        .prepare(
          "update workers set status = 'exited', ended_at = ?, exit_code = ?, error_text = ?, current_action = 'failed' where id = ?",
        )
        .run(iso, exitCode, String(reason).slice(0, 1000), workerId);
      this.store.db
        .prepare("update leases set status = 'released' where worker_id = ? and status = 'active'")
        .run(workerId);
      this.store.db.prepare("delete from locks where worker_id = ?").run(workerId);
      if (task && ["running", "queued", "review"].includes(task.status)) {
        const failures = task.failure_count + 1;
        const blocked = failures >= task.max_attempts;
        this.store.updateTask(task.id, {
          failure_count: failures,
          status: blocked ? "blocked" : "queued",
          blocked_reason: blocked ? String(reason).slice(0, 500) : null,
          requires_rca: failures >= 2 ? 1 : 0,
        });
        this.store.audit(worker.agent, "attempt_failed", task.id, String(reason).slice(0, 500));
        return this.store.getTask(task.id);
      }
      return null;
    });
  }

  recordEvidence(evidence) {
    const testedAt = evidence.tested_at || nowIso(this.now());
    const result = this.store.db
      .prepare(
        `insert into evidence (
          task_id, resource, test_id, status, type, commit_sha, config_fingerprint, environment,
          tested_at, expected, actual, evidence_path, cleanup_status, notes, reviewer_model,
          author_model, reviewer_verdict
        ) values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        evidence.task_id ?? null,
        evidence.resource,
        evidence.test_id,
        evidence.status,
        evidence.type || "unit",
        evidence.commit_sha ?? null,
        evidence.config_fingerprint ?? null,
        evidence.environment ?? "local",
        testedAt,
        evidence.expected ?? null,
        evidence.actual ?? null,
        evidence.evidence_path ?? null,
        evidence.cleanup_status ?? "not_applicable",
        evidence.notes ?? null,
        evidence.reviewer_model ?? null,
        evidence.author_model ?? null,
        evidence.reviewer_verdict ?? null,
      );
    const evId = Number(result.lastInsertRowid);
    this.upsertCoverageFromEvidence(evidence, testedAt);
    return evId;
  }

  upsertCoverageFromEvidence(evidence, testedAt) {
    const existing = this.store.db
      .prepare("select * from coverage where resource = ? and test_id = ?")
      .get(evidence.resource, evidence.test_id);
    if (existing) {
      this.store.db
        .prepare(
          `update coverage set status = ?, type = ?, commit_sha = ?, config_fingerprint = ?, environment = ?,
             tested_at = ?, expected = ?, actual = ?, evidence_path = ?, cleanup_status = ?, notes = ?, updated_at = ?
           where id = ?`,
        )
        .run(
          evidence.status,
          evidence.type || existing.type || "unit",
          evidence.commit_sha ?? existing.commit_sha,
          evidence.config_fingerprint ?? existing.config_fingerprint,
          evidence.environment ?? "local",
          testedAt,
          evidence.expected ?? existing.expected,
          evidence.actual ?? existing.actual,
          evidence.evidence_path ?? existing.evidence_path,
          evidence.cleanup_status ?? existing.cleanup_status,
          evidence.notes ?? existing.notes,
          nowIso(this.now()),
          existing.id,
        );
    } else {
      const phone = /^\+\d{10,15}$/.test(evidence.resource) ? evidence.resource : null;
      this.store.db
        .prepare(
          `insert into coverage (
            resource_type, resource, label, phone_number, test_id, status, commit_sha, config_fingerprint,
            environment, tested_at, expected, actual, evidence_path, cleanup_status, type, notes, updated_at
          ) values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          evidence.resource_type || (phone ? "phone_number" : "resource"),
          evidence.resource,
          evidence.label ?? evidence.resource,
          phone,
          evidence.test_id,
          evidence.status,
          evidence.commit_sha ?? null,
          evidence.config_fingerprint ?? null,
          evidence.environment ?? "local",
          testedAt,
          evidence.expected ?? null,
          evidence.actual ?? null,
          evidence.evidence_path ?? null,
          evidence.cleanup_status ?? "not_applicable",
          evidence.type || "unit",
          evidence.notes ?? null,
          nowIso(this.now()),
        );
    }
  }

  acceptTask(taskId, review = {}) {
    if (!review.reviewerModel) throw new Error("reviewerModel is required");
    assertAllowedModel(review.reviewerModel);
    if (review.verdict !== "pass") {
      throw new Error("Only a passing independent review can accept a task");
    }
    const task = this.store.getTask(taskId);
    if (!task) throw new Error(`Unknown task: ${taskId}`);
    const attempts = this.store.listAttempts(taskId);
    const latest = attempts.at(-1);
    const authorModel = review.authorModel || latest?.model || task.author_model;
    if (!authorModel) throw new Error("authorModel is required");
    assertAllowedModel(authorModel);
    if (review.reviewerModel === authorModel) {
      const error = new Error("Reviewer must run on a different model from the author");
      error.code = "SAME_MODEL_REVIEWER";
      throw error;
    }
    if (task.status === "blocked") throw new Error("Blocked task cannot be accepted");
    if (!review.evidencePath && !review.summary) {
      throw new Error("Evidence path or review summary is required");
    }
    return this.store.tx(() => {
      const iso = nowIso(this.now());
      if (review.evidencePath || review.testStatus || review.resource) {
        this.recordEvidence({
          task_id: taskId,
          resource: review.resource || `task:${taskId}`,
          test_id: review.testId || `${taskId}-review`,
          status: review.testStatus || "PASSED",
          type: review.type || "unit",
          commit_sha: review.commitSha ?? task.commit_sha ?? null,
          config_fingerprint: review.configFingerprint ?? null,
          environment: review.environment || "local",
          expected: review.expected || task.acceptance || "Task acceptance checks pass",
          actual: review.actual || review.summary || "Independent review passed",
          evidence_path: review.evidencePath ?? null,
          cleanup_status: review.cleanupStatus || "verified",
          notes: review.notes || null,
          reviewer_model: review.reviewerModel,
          author_model: authorModel,
          reviewer_verdict: "pass",
        });
      }
      this.store.updateTask(taskId, {
        status: "passed",
        commit_sha: review.commitSha ?? task.commit_sha ?? null,
        evidence_ref: review.evidencePath ?? task.evidence_ref ?? null,
        completed_at: iso,
        blocked_reason: null,
      });
      this.store.audit(review.reviewerModel, "task_accepted", taskId, `author=${authorModel}`);
      return this.store.getTask(taskId);
    });
  }

  integrateTask(taskId, options = {}) {
    return integrateTaskBranch(this, taskId, options);
  }

  addDecision(taskId, role, decision, rationale = "") {
    this.store.db
      .prepare("insert into decisions (task_id, role, decision, rationale, created_at) values (?, ?, ?, ?, ?)")
      .run(taskId ?? null, role, decision, rationale, nowIso(this.now()));
  }

  async checkCircuitBreaker({ healthCheck, now = this.now() } = {}) {
    const check = healthCheck || defaultLiteLlmHealthCheck;
    let healthy = false;
    try {
      healthy = Boolean(await check());
    } catch {
      healthy = false;
    }
    const attempts = this.store.db
      .prepare("select status from attempts order by id desc limit ?")
      .all(this.limits.failureWindow);
    const failures = attempts.filter((a) =>
      ["failed", "lease_expired", "timed_out"].includes(a.status),
    ).length;
    const breakerTripped = !healthy || failures >= this.limits.failureThreshold;
    this.store.setMeta("last_circuit_check", nowIso(now));
    if (breakerTripped) {
      this.store.setMeta("circuit_open", "1");
      const reason = !healthy
        ? "circuit: LiteLLM unreachable; no paid provider fallback"
        : `circuit: ${failures} failures in last ${attempts.length} attempts`;
      const wasActive = this.getState() === "active";
      if (wasActive) {
        this.store.setMeta("state", "paused");
        this.store.setMeta("pause_reason", reason);
        this.store.audit("controller", "circuit_breaker_opened", null, reason);
      }
      return { healthy, failures, open: true, reason, paused: wasActive };
    }
    const wasOpen = this.store.getMeta("circuit_open") === "1";
    this.store.setMeta("circuit_open", "0");
    if (wasOpen) {
      const reason = this.store.getMeta("pause_reason") || "";
      if (reason.startsWith("circuit:")) {
        this.store.setMeta("state", "active");
        this.store.setMeta("pause_reason", "");
      }
      this.store.audit("controller", "circuit_breaker_closed", null, "LiteLLM healthy");
    }
    return { healthy, failures, open: false, reason: null, paused: false };
  }

  allocatePort(taskId) {
    const used = new Set(
      this.store.db
        .prepare("select details from test_resources where resource_type = 'port' and status = 'allocated'")
        .all()
        .map((row) => {
          try {
            return Number(JSON.parse(row.details).port);
          } catch {
            return null;
          }
        })
        .filter(Boolean),
    );
    for (let port = ALLOWED_PORT_RANGE.start; port <= ALLOWED_PORT_RANGE.end; port++) {
      if (PROTECTED_PORTS.has(port) || used.has(port)) continue;
      const details = JSON.stringify({ port, taskId });
      this.store.db
        .prepare(
          `insert into test_resources (id, run_id, task_id, resource_type, resource_id, status, details, created_at, updated_at)
           values (?, ?, ?, 'port', ?, 'allocated', ?, ?, ?)
           on conflict(id) do update set status = 'allocated', details = excluded.details, updated_at = excluded.updated_at`,
        )
        .run(`port:${port}`, null, taskId, String(port), details, nowIso(this.now()), nowIso(this.now()));
      return port;
    }
    throw new Error("No free swarm port in 3100-3199");
  }

  releasePort(port) {
    this.store.db
      .prepare("update test_resources set status = 'released', updated_at = ? where id = ?")
      .run(nowIso(this.now()), `port:${port}`);
  }

  workerPrompt({ task, agent, decisions = [], relevantFiles = [], worktree }) {
    const definition = AGENTS[agent];
    return [
      `You are ${agent} (${definition.job}) working on swarm task ${task.id}: ${task.title}.`,
      "",
      "Read AGENTS.md and follow the hard rules: no push/deploy/live Telnyx writes; no .env reads; synthetic data only; no WebRTC or browser call audio; litellm models only.",
      "Do not mark this task done. The deterministic controller records completion only from tests, evidence, and independent review.",
      "",
      `Task: ${task.description || task.title}`,
      `Acceptance: ${task.acceptance || "Add or update tests, make the full suite and build pass, and report evidence."}`,
      `Write scope: ${(task.write_scope ?? []).join(", ") || "(read-only; do not edit files)"}`,
      relevantFiles.length ? `Relevant files: ${relevantFiles.join(", ")}` : "",
      decisions.length
        ? `Matching decisions:\n${decisions.map((d) => `- ${d.decision}: ${d.rationale || ""}`).join("\n")}`
        : "",
      worktree ? `Worktree: ${worktree}. Modify only your write scope and commit nothing; the controller integrates.` : "",
      "",
      "When finished, reply with a short summary, tests run, and any blockers. Do not claim completion without running tests.",
    ]
      .filter(Boolean)
      .join("\n");
  }

  getStatus(now = this.now()) {
    const tasks = this.store.listTasks();
    const taskCounts = {};
    for (const task of tasks) taskCounts[task.status] = (taskCounts[task.status] || 0) + 1;
    const workers = this.runningWorkers(now);
    const coverage = this.store.listCoverage();
    const coverageCounts = {};
    for (const row of coverage) coverageCounts[row.status] = (coverageCounts[row.status] || 0) + 1;
    return {
      state: this.getState(),
      pause_reason: this.store.getMeta("pause_reason") || "",
      circuit_open: this.store.getMeta("circuit_open") === "1",
      tasks: taskCounts,
      running_workers: workers.map((w) => ({
        id: w.id,
        agent: w.agent,
        model: w.model,
        task_id: w.task_id,
        pid: w.pid,
        session_id: w.session_id,
      })),
      coverage: coverageCounts,
      coverage_total: coverage.length,
      live_gate: readLiveGate(`${this.root}/live-test.json`, now).open ? "open" : "closed",
      last_circuit_check: this.store.getMeta("last_circuit_check"),
    };
  }

  auditTrail(limit = 100) {
    return {
      audit: this.store.listAudit(limit),
      decisions: this.store.listDecisions(),
      evidence: this.store.listEvidence().slice(0, limit),
    };
  }
}

export async function defaultLiteLlmHealthCheck({ timeoutMs = 4000 } = {}) {
  const base = (process.env.LITELLM_BASE_URL || "http://litellm-aiswe.query.prod.telnyx.io:4000/v1").replace(/\/v1\/?$/, "");
  const key = process.env.LITELLM_KEY || process.env.LITELLM_API_KEY || "";
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(`${base}/health`, {
      headers: key ? { "x-litellm-api-key": `Bearer ${key}` } : {},
      signal: controller.signal,
    });
    return response.ok;
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}

export const _internals = { json, sanitizedWorkerEnv, pickReviewerModel };
