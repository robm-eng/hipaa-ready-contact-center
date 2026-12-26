import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));

export const REPO_ROOT = path.resolve(HERE, "..", "..");
// The dedicated GET-only live runner may load TELNYX_API_KEY from the
// authoritative repo's .env (never from a worktree or printed to output).
export const AUTHORITATIVE_REPO_ROOT =
  process.env.CC_AUTHORITATIVE_REPO?.trim() || REPO_ROOT;
export const CC_SWARM_ROOT =
  process.env.CC_SWARM_ROOT?.trim() || path.join(os.homedir() || os.tmpdir(), ".cc-swarm");

export const PATHS = {
  root: CC_SWARM_ROOT,
  db: path.join(CC_SWARM_ROOT, "swarm.db"),
  logs: path.join(CC_SWARM_ROOT, "logs"),
  evidence: path.join(CC_SWARM_ROOT, "evidence"),
  reports: path.join(CC_SWARM_ROOT, "reports"),
  worktrees: path.join(CC_SWARM_ROOT, "worktrees"),
  liveGate: path.join(CC_SWARM_ROOT, "live-test.json"),
  controllerPid: path.join(CC_SWARM_ROOT, "controller.pid"),
  dashboardPid: path.join(CC_SWARM_ROOT, "dashboard.pid"),
  humanChecklist: path.join(CC_SWARM_ROOT, "reports", "HUMAN_CHECKLIST.md"),
  latestReport: path.join(CC_SWARM_ROOT, "reports", "latest.md"),
  intendedConfig: path.join(REPO_ROOT, "tools", "swarm", "intended-config.json"),
};

export const DEFAULT_LIMITS = {
  maxWorkers: 3,
  maxWriters: 2,
  maxAttempts: 3,
  leaseTtlMs: 15_000,
  heartbeatMs: 2_000,
  stepLimit: 40,
  timeLimitSec: 900,
  tokenLimit: 80_000,
  failureWindow: 10,
  failureThreshold: 5,
};

export const AGENTS = {
  "cc-orchestrator": {
    name: "cc-orchestrator",
    job: "Turns findings into bounded tasks and resolves conflicts",
    writesCode: false,
    model: "litellm/GLM-5.3",
    steps: 12,
    kind: "orchestrator",
  },
  "cc-backend": {
    name: "cc-backend",
    job: "Telephony, data, auth, webhooks",
    writesCode: true,
    model: "litellm/GLM-5.3",
    steps: 60,
    kind: "backend",
  },
  "cc-frontend": {
    name: "cc-frontend",
    job: "Workspace UI and design system",
    writesCode: true,
    model: "litellm/Kimi-K3",
    steps: 60,
    kind: "frontend",
  },
  "cc-reviewer": {
    name: "cc-reviewer",
    job: "Architecture, regression, security and compliance review",
    writesCode: false,
    model: "litellm/Kimi-K3",
    steps: 20,
    kind: "reviewer",
  },
  "cc-qa": {
    name: "cc-qa",
    job: "Independent tests written from the spec, plus browser journeys",
    writesCode: true,
    writesTestsOnly: true,
    model: "litellm/DeepSeek-V4.1-Flash",
    steps: 40,
    kind: "qa",
  },
  "cc-scout": {
    name: "cc-scout",
    job: "Cheap read-only inventory and docs checks",
    writesCode: false,
    model: "litellm/GLM-5.3-Flash",
    steps: 20,
    kind: "scout",
  },
};

export const SWARM_AGENT_NAMES = Object.keys(AGENTS);

export const MODEL_AGENT = Object.fromEntries(
  Object.values(AGENTS).map((agent) => [agent.model, agent.name]),
);

export const ALLOWED_MODEL_PREFIX = "litellm/";

export const HOT_FILES = ["lib/call-engine.mjs", "lib/runtime.mjs"];

export const PROTECTED_PORTS = new Set([3000, 3010, 3011, 3014, 3027]);

export const ALLOWED_PORT_RANGE = { start: 3100, end: 3199 };

export const TELNYX_ENV_KEYS = [
  "TELNYX_API_KEY",
  "TELNYX_PUBLIC_KEY",
  "TELNYX_LITELLM_API_KEY",
  "TELNYX_ACCOUNT_ID",
  "TELNYX_CONNECTION_ID",
  "TELNYX_FROM_NUMBER",
  "TELNYX_MESSAGING_PROFILE_ID",
  "TELNYX_FAX_APPLICATION_ID",
  "TELNYX_RUNTIME_BINDINGS",
  "TELNYX_EDGE_TOKEN",
];

export const COVERAGE_STATUSES = [
  "NOT_TESTED",
  "RUNNING",
  "PASSED",
  "FAILED",
  "PARTIAL",
  "BLOCKED",
  "STALE",
  "NOT_APPLICABLE",
  "AWAITING_HUMAN_VERIFICATION",
];

export const COVERAGE_TYPES = [
  "static",
  "unit",
  "mocked",
  "browser",
  "live",
  "AI-assisted",
  "post-cleanup",
  "human",
];

export const READINESS_STAGES = [
  "Development",
  "Automated tests passed",
  "AI-assisted passed",
  "Cleanup verified",
  "Production-equivalent passed",
  "Awaiting human",
  "Human accepted",
  "Demo ready",
  "Deployment ready",
];

export function pickReviewerModel(authorModel, track = "") {
  const normalizedTrack = String(track || "").toLowerCase();
  const preferred =
    normalizedTrack.includes("front") || normalizedTrack === "ui"
      ? "litellm/GLM-5.3"
      : "litellm/Kimi-K3";
  if (preferred !== authorModel) return preferred;
  return authorModel === "litellm/GLM-5.3" ? "litellm/Kimi-K3" : "litellm/GLM-5.3";
}

export function sanitizedWorkerEnv(baseEnv = process.env, extra = {}) {
  const env = { ...baseEnv };
  for (const key of Object.keys(env)) {
    if (key.startsWith("TELNYX_")) delete env[key];
  }
  for (const key of TELNYX_ENV_KEYS) delete env[key];
  return { ...env, ...extra };
}

export function assertAllowedModel(model) {
  if (typeof model !== "string" || !model.startsWith(ALLOWED_MODEL_PREFIX)) {
    throw new Error(`Swarm model must start with ${ALLOWED_MODEL_PREFIX}: ${model}`);
  }
  return model;
}
