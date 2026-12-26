// Controller-side integration of a reviewed task worktree back into the
// integration branch. Workers modify only their task write scope and commit
// nothing; the controller validates the diff, commits, and cherry-picks it.
//
// Safety rules enforced in code:
// - the task must have passed independent review
// - paused tracks (for example Track C while UI redesign is pending) never integrate
// - only files in the task write scope may change
// - .env files are never allowed
// - conflicts abort cleanly and leave the integration branch untouched
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";
import { REPO_ROOT } from "./config.mjs";

function git(cwd, args, options = {}) {
  return execFileSync("git", ["-C", cwd, ...args], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    ...options,
  }).trim();
}

function parsePorcelain(output) {
  const paths = [];
  for (const line of output.split("\n")) {
    if (!line.trim()) continue;
    // Porcelain v1 lines are "XY path" where leading status spaces are significant.
    let entry = line.slice(3).trim();
    if (entry.includes(" -> ")) entry = entry.split(" -> ").pop();
    if (entry.startsWith('"') && entry.endsWith('"')) entry = entry.slice(1, -1);
    paths.push(entry);
  }
  return paths;
}

function rawGit(cwd, args) {
  return execFileSync("git", ["-C", cwd, ...args], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).replace(/\r?\n$/, "");
}

function safeId(value) {
  return String(value).replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 80);
}

export function integrateTask(controller, taskId, options = {}) {
  const repoRoot = controller.repoRoot || REPO_ROOT;
  const integrationBranch = options.integrationBranch || controller.store.getMeta("integration_branch") || "swarm/integration";
  const task = controller.store.getTask(taskId);
  if (!task) throw Object.assign(new Error(`Unknown task: ${taskId}`), { code: "UNKNOWN_TASK" });
  if (task.status !== "passed") {
    throw Object.assign(new Error(`Task ${taskId} must pass review before integration (status=${task.status}).`), {
      code: "TASK_NOT_ACCEPTED",
    });
  }
  const paused = controller.pausedTracks().map((track) => String(track).toUpperCase());
  if (paused.includes(String(task.track || "").toUpperCase())) {
    throw Object.assign(new Error(`Track ${task.track} is paused; cannot integrate ${taskId}.`), {
      code: "TRACK_PAUSED",
    });
  }
  const scope = task.write_scope ?? [];
  if (scope.length === 0) {
    return { integrated: false, skipped: true, reason: "no_write_scope", taskId };
  }

  const attempts = controller.store.listAttempts(taskId);
  const candidates = options.workerId
    ? attempts.filter((attempt) => attempt.worker_id === options.workerId)
    : attempts;
  const attempt = candidates
    .slice()
    .reverse()
    .find((item) => item.branch && item.worktree);
  if (!attempt) {
    throw Object.assign(new Error(`No worker worktree recorded for task ${taskId}.`), {
      code: "NO_WORKTREE",
    });
  }
  if (!existsSync(attempt.worktree)) {
    throw Object.assign(new Error(`Worker worktree missing for task ${taskId}.`), {
      code: "WORKTREE_MISSING",
    });
  }
  const branch = attempt.branch || `swarm/task-${safeId(taskId)}-${safeId(attempt.worker_id)}`;
  if (existsSync(path.join(attempt.worktree, ".env"))) {
    throw Object.assign(new Error("Refusing to integrate a worktree containing .env."), {
      code: "ENV_FILE_FORBIDDEN",
    });
  }

  const currentBranch = git(repoRoot, ["rev-parse", "--abbrev-ref", "HEAD"]);
  if (currentBranch !== integrationBranch) {
    throw Object.assign(
      new Error(`Integration must run on ${integrationBranch} (currently ${currentBranch}).`),
      { code: "WRONG_INTEGRATION_BRANCH" },
    );
  }

  // Commit any uncommitted work in the task worktree and validate every path
  // against the task write scope before touching the integration branch.
  let status = "";
  try {
    status = rawGit(attempt.worktree, ["status", "--porcelain"]);
  } catch (error) {
    throw Object.assign(new Error(`Unable to inspect worktree: ${error.message}`), {
      code: "WORKTREE_STATUS_FAILED",
    });
  }
  const changed = parsePorcelain(status);
  const forbidden = changed.filter((file) => path.basename(file) === ".env" || file.startsWith(".env."));
  if (forbidden.length > 0) {
    throw Object.assign(new Error(`Refusing to integrate secret files: ${forbidden.join(", ")}`), {
      code: "ENV_FILE_FORBIDDEN",
    });
  }
  const normalizedScope = new Set(scope.map((file) => file.replace(/^\.\//, "")));
  const outside = changed.filter((file) => !normalizedScope.has(file.replace(/^\.\//, "")));
  if (outside.length > 0) {
    throw Object.assign(
      new Error(`Task ${taskId} changed files outside its write scope: ${outside.join(", ")}`),
      { code: "OUT_OF_SCOPE_CHANGES", paths: outside },
    );
  }

  let taskCommit = null;
  if (changed.length > 0) {
    git(attempt.worktree, ["add", "-A"]);
    const message = options.message || `Task ${taskId}: ${task.title}`;
    git(attempt.worktree, [
      "-c",
      "user.name=cc-swarm controller",
      "-c",
      "user.email=cc-swarm@localhost",
      "commit",
      "-m",
      message,
    ]);
    taskCommit = git(attempt.worktree, ["rev-parse", "HEAD"]);
  } else {
    // No working changes: maybe the worker committed on its branch directly.
    const integrationHead = git(repoRoot, ["rev-parse", "HEAD"]);
    const branchHead = git(attempt.worktree, ["rev-parse", "HEAD"]);
    if (branchHead === integrationHead) {
      return { integrated: false, skipped: true, reason: "no_changes", taskId, branch };
    }
    const ahead = git(repoRoot, ["rev-list", "--count", `${integrationHead}..${branchHead}`]);
    if (Number(ahead) === 0) {
      return { integrated: false, skipped: true, reason: "no_changes", taskId, branch };
    }
    taskCommit = branchHead;
  }

  // Cherry-pick onto the integration branch. Conflicts abort cleanly.
  try {
    git(repoRoot, [
      "-c",
      "user.name=cc-swarm controller",
      "-c",
      "user.email=cc-swarm@localhost",
      "cherry-pick",
      "--no-commit",
      taskCommit,
    ]);
    const committed = git(repoRoot, [
      "-c",
      "user.name=cc-swarm controller",
      "-c",
      "user.email=cc-swarm@localhost",
      "commit",
      "-m",
      options.message || `Integrate task ${taskId}: ${task.title}`,
    ]);
    const integrationCommit = git(repoRoot, ["rev-parse", "--short", "HEAD"]);
    controller.store.updateTask(taskId, { commit_sha: integrationCommit, evidence_ref: `git:${integrationCommit}` });
    controller.store.audit("controller", "task_integrated", taskId, `branch=${branch} commit=${integrationCommit}`);
    return {
      integrated: true,
      taskId,
      branch,
      taskCommit,
      integrationCommit,
      changed,
      output: committed,
    };
  } catch (error) {
    try {
      git(repoRoot, ["cherry-pick", "--abort"]);
    } catch {
      try {
        git(repoRoot, ["reset", "--hard", "HEAD"]);
      } catch {
        // leave state for operator
      }
    }
    controller.store.audit("controller", "task_integration_failed", taskId, String(error?.message || "").slice(0, 400));
    throw Object.assign(new Error(`Integration conflict for ${taskId}: ${error?.message || error}`), {
      code: "INTEGRATION_CONFLICT",
    });
  }
}

export function integrationHelpers() {
  return { parsePorcelain };
}
