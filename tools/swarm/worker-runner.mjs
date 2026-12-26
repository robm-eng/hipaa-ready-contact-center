import { spawn, execFileSync } from "node:child_process";
import { createWriteStream, existsSync, mkdirSync, symlinkSync, rmSync, statSync } from "node:fs";
import path from "node:path";
import { PATHS, REPO_ROOT, TELNYX_ENV_KEYS, sanitizedWorkerEnv } from "./config.mjs";

function safeId(value) {
  return String(value).replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 80);
}

export function prepareWorkerWorktree(controller, task, workerId) {
  const isWriter = (task.write_scope?.length ?? 0) > 0;
  if (!isWriter) {
    return { worktree: controller.repoRoot || REPO_ROOT, branch: null, port: null, isWriter: false };
  }
  const repoRoot = controller.repoRoot || REPO_ROOT;
  const branch = `swarm/task-${safeId(task.id)}-${safeId(workerId)}`;
  const worktree = path.join(PATHS.worktrees, `task-${safeId(task.id)}-${safeId(workerId)}`);
  if (existsSync(worktree)) {
    throw new Error(`Worktree path already exists: ${worktree}`);
  }
  const head = execFileSync("git", ["-C", repoRoot, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
  execFileSync("git", ["-C", repoRoot, "worktree", "add", "-b", branch, worktree, head], {
    stdio: "pipe",
  });
  const sourceNodeModules = path.join(repoRoot, "node_modules");
  if (existsSync(sourceNodeModules) && !existsSync(path.join(worktree, "node_modules"))) {
    symlinkSync(sourceNodeModules, path.join(worktree, "node_modules"));
  }
  if (existsSync(path.join(worktree, ".env"))) {
    throw new Error("Task worktree must not contain .env");
  }
  mkdirSync(path.join(worktree, ".data"), { recursive: true });
  const port = controller.allocatePort(task.id);
  return { worktree, branch, port, isWriter: true };
}

export function removeWorkerWorktree(repoRoot, worktree, branch, { force = false } = {}) {
  if (worktree && existsSync(worktree)) {
    try {
      execFileSync("git", ["-C", repoRoot, "worktree", "remove", ...(force ? ["--force"] : []), worktree], {
        stdio: "pipe",
      });
    } catch {
      if (force) rmSync(worktree, { recursive: true, force: true });
    }
  }
  if (branch) {
    try {
      execFileSync("git", ["-C", repoRoot, "branch", "-D", branch], { stdio: "pipe" });
    } catch {
      // branch may not exist or may be checked out elsewhere
    }
  }
}

export function startOpencodeWorker({
  controller,
  workerId,
  task,
  agent,
  model,
  prompt,
  cwd,
  worktree = null,
  branch = null,
  port = null,
  logPath = null,
  timeoutMs = (task.time_limit_sec || 900) * 1000,
  heartbeatMs = controller.limits.heartbeatMs,
  opencodeBin = process.env.CC_SWARM_OPENCODE_BIN || "opencode",
  extraEnv = {},
}) {
  mkdirSync(path.dirname(logPath || path.join(PATHS.logs, "worker.log")), { recursive: true });
  const actualLogPath = logPath || path.join(PATHS.logs, `${safeId(task.id)}-${safeId(workerId)}-${Date.now()}.log`);
  const logStream = createWriteStream(actualLogPath, { flags: "a" });
  const args = [
    "run",
    "--agent",
    agent,
    "--model",
    model,
    "--format",
    "json",
    "--title",
    `swarm-${task.id}-${workerId}`,
    "--auto",
    "--standalone",
    prompt,
  ];
  const env = sanitizedWorkerEnv(process.env, {
    CC_SWARM_TASK_ID: String(task.id),
    CC_SWARM_WORKER_ID: String(workerId),
    CC_SWARM_PORT: port ? String(port) : "",
    CC_LOCAL_DB_PATH: port ? path.join(cwd, ".data", "cc.sqlite") : "",
    NEXT_TELEMETRY_DISABLED: "1",
    ...extraEnv,
  });
  for (const key of TELNYX_ENV_KEYS) delete env[key];
  const child = spawn(opencodeBin, args, {
    cwd,
    env,
    detached: true,
    stdio: ["ignore", "pipe", "pipe"],
  });
  const state = {
    pid: child.pid,
    sessionId: null,
    text: [],
    eventCount: 0,
    stepCount: 0,
    outputChars: 0,
    stderr: "",
    timedOut: false,
    killed: false,
    exitCode: null,
    signal: null,
    spawnError: null,
  };
  let buffer = "";
  const parseLine = (line) => {
    if (!line.trim()) return;
    logStream.write(line + "\n");
    let event;
    try {
      event = JSON.parse(line);
    } catch {
      state.outputChars += line.length;
      return;
    }
    state.eventCount += 1;
    if (event.sessionID && !state.sessionId) {
      state.sessionId = event.sessionID;
      controller.attachWorkerProcess(workerId, {
        pid: child.pid,
        session_id: state.sessionId,
        log_path: actualLogPath,
        worktree: worktree || undefined,
        branch: branch || undefined,
        port: port || undefined,
        current_action: `working on ${task.id}`,
      });
    }
    if (event.type === "step_start") state.stepCount += 1;
    const part = event.part || {};
    if (typeof part.text === "string") {
      state.text.push(part.text);
      state.outputChars += part.text.length;
    }
    if (event.type === "tool") {
      state.outputChars += JSON.stringify(event.part || "").length;
    }
  };
  child.stdout.on("data", (chunk) => {
    buffer += chunk.toString("utf8");
    let idx;
    while ((idx = buffer.indexOf("\n")) >= 0) {
      parseLine(buffer.slice(0, idx));
      buffer = buffer.slice(idx + 1);
    }
  });
  child.stderr.on("data", (chunk) => {
    const text = chunk.toString("utf8");
    state.stderr += text;
    logStream.write(`[stderr] ${text}`);
  });
  child.on("error", (error) => {
    state.spawnError = error;
  });

  controller.attachWorkerProcess(workerId, {
    pid: child.pid,
    log_path: actualLogPath,
    worktree: worktree || undefined,
    branch: branch || undefined,
    port: port || undefined,
    current_action: `starting ${task.id}`,
  });

  const heartbeat = setInterval(() => {
    try {
      controller.heartbeat(workerId);
    } catch {
      // lease may already have been recovered
    }
  }, Math.max(250, heartbeatMs));
  if (typeof heartbeat.unref === "function") heartbeat.unref();

  let timeout = null;
  const clearAll = () => {
    clearInterval(heartbeat);
    if (timeout) clearTimeout(timeout);
  };
  const kill = (reason = "killed") => {
    if (state.killed) return;
    state.killed = true;
    state.killReason = reason;
    clearAll();
    try {
      process.kill(-child.pid, "SIGTERM");
    } catch {
      try {
        child.kill("SIGTERM");
      } catch {
        // process may already be gone
      }
    }
    setTimeout(() => {
      try {
        process.kill(-child.pid, "SIGKILL");
      } catch {
        try {
          child.kill("SIGKILL");
        } catch {
          // ignore
        }
      }
    }, 1500).unref?.();
  };
  if (timeoutMs > 0) {
    timeout = setTimeout(() => {
      state.timedOut = true;
      kill("timeout");
    }, timeoutMs);
    if (typeof timeout.unref === "function") timeout.unref();
  }

  const result = new Promise((resolve) => {
    child.on("close", (code, signal) => {
      if (buffer.trim()) parseLine(buffer);
      clearAll();
      state.exitCode = code;
      state.signal = signal;
      logStream.end();
      const promptChars = prompt.length;
      const tokensIn = Math.max(1, Math.round(promptChars / 4));
      const tokensOut = Math.max(1, Math.round(state.outputChars / 4));
      resolve({
        code,
        signal,
        sessionId: state.sessionId,
        pid: child.pid,
        text: state.text.join("").trim(),
        tokensIn,
        tokensOut,
        steps: state.stepCount,
        events: state.eventCount,
        timedOut: state.timedOut,
        killed: state.killed,
        killReason: state.killReason || null,
        spawnError: state.spawnError ? state.spawnError.message : null,
        stderr: state.stderr.slice(-2000),
        logPath: actualLogPath,
        worktree,
        branch,
        port,
      });
    });
  });

  return {
    child,
    pid: child.pid,
    logPath: actualLogPath,
    result,
    kill,
    getSessionId: () => state.sessionId,
    state,
    get pidAlive() {
      try {
        process.kill(child.pid, 0);
        return true;
      } catch {
        return false;
      }
    },
  };
}

export async function finalizeOpencodeWorker(controller, workerId, task, result, { tokenLimit = null } = {}) {
  controller.recordUsage(workerId, {
    tokensIn: result.tokensIn,
    tokensOut: result.tokensOut,
    costUsd: 0,
    estimated: true,
  });
  if (result.spawnError) {
    return controller.failAttempt(workerId, `spawn failed: ${result.spawnError}`, { exitCode: -1 });
  }
  if (result.timedOut) {
    return controller.failAttempt(workerId, "time limit exceeded", { exitCode: 124 });
  }
  if (result.killed) {
    return controller.failAttempt(workerId, `worker killed: ${result.killReason || "unknown"}`, {
      exitCode: 137,
    });
  }
  if (result.code !== 0) {
    return controller.failAttempt(workerId, `worker exit ${result.code}: ${result.stderr || result.signal || ""}`, {
      exitCode: result.code ?? 1,
    });
  }
  if (result.steps > (task.steps_limit || 40)) {
    return controller.failAttempt(workerId, `step limit exceeded (${result.steps} > ${task.steps_limit})`, {
      exitCode: 125,
    });
  }
  if (tokenLimit && result.tokensIn + result.tokensOut > tokenLimit) {
    return controller.failAttempt(workerId, `token limit exceeded (${result.tokensIn + result.tokensOut} > ${tokenLimit})`, {
      exitCode: 126,
    });
  }
  if (!result.text) {
    return controller.failAttempt(workerId, "worker returned no text summary", { exitCode: 1 });
  }
  return controller.submitForReview(workerId, {
    summary: result.text.slice(0, 2000),
    sessionId: result.sessionId,
  });
}

export async function runOpencodeTask(controller, task, { agent, model, workerId } = {}) {
  if (!workerId) workerId = `w_${safeId(task.id)}_${Date.now()}`;
  controller.registerWorker({ id: workerId, agent, model });
  const claim = controller.claimNext({ workerId, agent });
  if (!claim) return { claimed: false, workerId };
  const definition = controller.workerPrompt({
    task: claim.task,
    agent,
    decisions: controller.store
      .listDecisions()
      .filter((d) => !d.task_id || d.task_id === task.id)
      .slice(-20),
    relevantFiles: claim.task.write_scope,
    worktree: null,
  });
  const prep = prepareWorkerWorktree(controller, claim.task, workerId);
  const prompt = controller.workerPrompt({
    task: claim.task,
    agent,
    decisions: controller.store
      .listDecisions()
      .filter((d) => !d.task_id || d.task_id === task.id)
      .slice(-20),
    relevantFiles: claim.task.write_scope,
    worktree: prep.worktree,
  });
  const worker = startOpencodeWorker({
    controller,
    workerId,
    task: claim.task,
    agent,
    model: claim.model,
    prompt: prompt || definition,
    cwd: prep.worktree,
    worktree: prep.worktree,
    branch: prep.branch,
    port: prep.port,
  });
  const result = await worker.result;
  return { claimed: true, workerId, claim, prep, worker, result };
}
