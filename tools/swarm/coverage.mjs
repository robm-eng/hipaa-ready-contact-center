import { createHash } from "node:crypto";
import { readdir, readFile, stat } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { COVERAGE_STATUSES, PATHS, REPO_ROOT } from "./config.mjs";
import { nowIso } from "./store.mjs";

const FINGERPRINT_FILES = [
  "lib/seed-data.mjs",
  "lib/ivr.mjs",
  "lib/runtime.mjs",
  "lib/operator-gate.mjs",
  "lib/webhook-guard.mjs",
  "lib/staff-phone.mjs",
  "tools/swarm/intended-config.json",
  "opencode.jsonc",
];

async function walkFiles(dir, result = []) {
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return result;
  }
  for (const entry of entries) {
    if (["node_modules", ".next", ".git", ".data", "build", "docs"].includes(entry.name)) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) await walkFiles(full, result);
    else result.push(full);
  }
  return result;
}

export async function computeConfigFingerprint(repoRoot = REPO_ROOT) {
  const hash = createHash("sha256");
  const files = new Set();
  for (const rel of FINGERPRINT_FILES) {
    files.add(path.join(repoRoot, rel));
  }
  for (const dir of ["app", "components/workspace", "migrations"]) {
    for (const file of await walkFiles(path.join(repoRoot, dir))) files.add(file);
  }
  for (const file of [...files].sort()) {
    let data = "";
    try {
      data = await readFile(file, "utf8");
    } catch {
      continue;
    }
    hash.update(path.relative(repoRoot, file));
    hash.update("\0");
    hash.update(data);
    hash.update("\0");
  }
  return hash.digest("hex").slice(0, 16);
}

export async function computeFileFingerprint(files = []) {
  const hash = createHash("sha256");
  for (const file of [...files].sort()) {
    try {
      hash.update(file);
      hash.update("\0");
      hash.update(await readFile(file));
      hash.update("\0");
    } catch {
      // missing files contribute nothing
    }
  }
  return hash.digest("hex").slice(0, 16);
}

async function exists(p) {
  try {
    await stat(p);
    return true;
  } catch {
    return false;
  }
}

function routePathFromFile(rel) {
  const parts = rel.split(path.sep);
  const appIndex = parts.indexOf("app");
  const rest = parts.slice(appIndex + 1);
  rest.pop(); // route.js or page.jsx
  const cleaned = rest
    .filter((segment) => segment !== "api" || rest[0] !== "api")
    .map((segment) => {
      if (segment.startsWith("[") && segment.endsWith("]")) return `:${segment.slice(1, -1)}`;
      return segment;
    });
  if (rel.includes(`${path.sep}api${path.sep}`)) return "/" + rest.join("/");
  return cleaned.length ? "/" + cleaned.filter((s, idx) => !(idx === 0 && s === "api")).join("/") : "/";
}

export async function buildInventory(repoRoot = REPO_ROOT) {
  const rows = [];
  const seen = new Set();
  const add = (row) => {
    if (!row.resource) return;
    if (seen.has(row.resource)) return;
    seen.add(row.resource);
    rows.push({
      resource_type: row.resource_type,
      resource: row.resource,
      label: row.label ?? row.resource,
      phone_number: row.phone_number ?? null,
      agent_id: row.agent_id ?? null,
      status: row.status ?? "NOT_TESTED",
      type: row.type ?? "static",
      reason: row.reason ?? null,
      notes: row.notes ?? null,
    });
  };

  let intended = { numbers: [], applications: [], assistants: [], roles: [], staffPhones: [] };
  try {
    intended = JSON.parse(await readFile(path.join(repoRoot, "tools", "swarm", "intended-config.json"), "utf8"));
  } catch {
    // use empty intended config
  }

  // Configuration-driven numbers.
  for (const entry of intended.numbers ?? []) {
    add({
      resource_type: "phone_number",
      resource: `number:${entry.number}`,
      label: `${entry.number} — ${entry.role}`,
      phone_number: entry.number,
      status: entry.testStatus || "NOT_TESTED",
      reason: entry.reason || null,
      notes: `application=${entry.application || "unknown"}; owner=${entry.owner || "unknown"}`,
    });
  }

  // Fictional 1,000-number inventory from product seed code.
  try {
    const mod = await import(pathToFileURL(path.join(repoRoot, "lib", "number-inventory.mjs")).href);
    for (const row of mod.buildSampleInventory()) {
      add({
        resource_type: "phone_number",
        resource: `number:${row.phone_number}`,
        label: `${row.phone_number} — fictional ${row.use} (${row.id})`,
        phone_number: row.phone_number,
        // Fictional 555 rows exist only in the in-app porting demo; they are
        // not real Telnyx lines and cannot be called, ported, or live-tested.
        status: "NOT_APPLICABLE",
        reason: "Fictional 555 demo inventory row; not a real Telnyx line.",
        notes: `demo inventory; carrier=${row.current_carrier}; target=${row.target_application}`,
      });
    }
  } catch {
    // ignore if module shape changed; code scan below still adds seed numbers
  }

  // Agents, queues, contacts from seed code.
  try {
    const seed = await import(pathToFileURL(path.join(repoRoot, "lib", "seed-data.mjs")).href);
    for (const agent of [...(seed.AGENTS ?? []), ...(seed.CLINICIANS ?? [])]) {
      add({
        resource_type: "agent",
        resource: `agent:${agent.id}`,
        label: `${agent.display_name} — ${agent.role_label || "agent"}`,
        agent_id: agent.id,
        notes: `demo status=${agent.status}; endpoint_type=${agent.endpoint_type}`,
      });
      const endpoint = agent.endpoint_type === "pstn" ? agent.pstn_endpoint : agent.sip_endpoint;
      const phone = /^\+\d{10,15}$/.test(agent.pstn_endpoint || "") ? agent.pstn_endpoint : null;
      add({
        resource_type: "agent_phone",
        resource: `agent_phone:${agent.id}`,
        label: `${agent.display_name} — ${endpoint || "unconfigured phone"}`,
        phone_number: phone,
        agent_id: agent.id,
        // The roster ships fictional demo endpoints. Until the owner supplies
        // real reachable staff phones, the real phone path is blocked.
        status: "BLOCKED",
        reason: "No real staff phone supplied by owner; demo uses a fictional 555/sample endpoint and the live-test gate is closed.",
        notes: /555/.test(phone || "") ? "fictional 555 demo phone; real staff phone pending owner" : "SIP or external endpoint",
      });
      if (phone) {
        add({
          resource_type: "phone_number",
          resource: `number:${phone}`,
          label: `${phone} — fictional demo phone for ${agent.display_name}`,
          phone_number: phone,
          status: "NOT_APPLICABLE",
          reason: "Fictional 555 demo phone; not a real Telnyx line.",
          notes: `demo agent endpoint for ${agent.id}`,
        });
      }
    }
    for (const queue of seed.QUEUES ?? []) {
      add({
        resource_type: "queue",
        resource: `queue:${queue.id}`,
        label: `${queue.name} (${queue.id})`,
        notes: `skill=${queue.skill}`,
      });
    }
    for (const contact of seed.SAMPLE_CONTACTS ?? []) {
      add({
        resource_type: "contact",
        resource: `contact:${contact.id}`,
        label: `${contact.label} — ${contact.number}`,
        phone_number: contact.number,
      });
    }
  } catch {
    // ignore
  }

  // Staff phones explicitly listed in intended config (e.g. owner-provided).
  for (const staff of intended.staffPhones ?? []) {
    add({
      resource_type: "agent_phone",
      resource: `agent_phone:${staff.agentId}`,
      label: `${staff.agentId} — ${staff.number}`,
      phone_number: staff.number,
      agent_id: staff.agentId,
      notes: staff.verified ? "owner-provided" : "needs owner verification",
    });
  }

  for (const app of intended.applications ?? []) {
    add({
      resource_type: "application",
      resource: `application:${app.name}:${app.type}`,
      label: `${app.name} (${app.type})`,
      notes: `recording=${app.recording ?? false}; destinations=${(app.whitelistedDestinations || []).join(",") || "n/a"}`,
    });
  }
  for (const assistant of intended.assistants ?? []) {
    add({
      resource_type: "assistant",
      resource: `assistant:${assistant.id}`,
      label: `${assistant.name} (${assistant.classification})`,
      notes: `role=${assistant.role}; operationalCallPath=${Boolean(assistant.operationalCallPath)}; dataRetention=${Boolean(assistant.dataRetention)}`,
    });
  }
  for (const role of intended.roles ?? []) {
    add({
      resource_type: "role",
      resource: `role:${role}`,
      label: role,
      notes: "role name declared in intended configuration",
    });
  }

  // API endpoints and pages from Next.js app tree.
  const appFiles = await walkFiles(path.join(repoRoot, "app"));
  for (const file of appFiles.sort()) {
    const rel = path.relative(repoRoot, file);
    if (rel.endsWith(path.join("route.js"))) {
      const source = await readFile(file, "utf8");
      const methods = [...source.matchAll(/export\s+async\s+function\s+(GET|POST|PATCH|PUT|DELETE|HEAD|OPTIONS)\b/g)].map(
        (match) => match[1],
      );
      const route = routePathFromFile(rel);
      if (methods.length === 0) continue;
      for (const method of methods) {
        add({
          resource_type: route.includes("/webhook") ? "webhook" : "api_endpoint",
          resource: `${route.includes("/webhook") ? "webhook" : "api"}:${method} ${route}`,
          label: `${method} ${route}`,
          notes: rel,
        });
      }
    } else if (rel.endsWith(path.join("page.jsx")) || rel.endsWith(path.join("page.js"))) {
      const route = routePathFromFile(rel);
      if (route === "/preview") {
        // Design-reference page that is a 404 in production unless UI_PREVIEW=1.
        add({
          resource_type: "page",
          resource: `page:${route}`,
          label: route,
          status: "NOT_APPLICABLE",
          reason: "Design-reference page; returns 404 in production unless UI_PREVIEW=1.",
          notes: rel,
        });
      } else {
        add({
          resource_type: "page",
          resource: `page:${route}`,
          label: route,
          notes: rel,
        });
      }
    }
  }

  // Workspace tabs from UI source.
  try {
    const workspace = await readFile(path.join(repoRoot, "components", "workspace", "Workspace.jsx"), "utf8");
    const viewBlock = /const views = \{([\s\S]*?)\};/.exec(workspace)?.[1] || "";
    for (const match of viewBlock.matchAll(/^\s*([a-zA-Z0-9_-]+):\s*(?:"|'|\{)/gm)) {
      add({
        resource_type: "page",
        resource: `page:/${match[1]}`,
        label: `Workspace tab: ${match[1]}`,
        notes: "discovered from components/workspace/Workspace.jsx",
      });
    }
  } catch {
    // ignore
  }

  // IVR branches from the live menu strings exported by lib/ivr.mjs
  // (now built from lib/menus.mjs rather than literal const strings).
  try {
    const ivr = await import(pathToFileURL(path.join(repoRoot, "lib", "ivr.mjs")).href);
    const texts = [ivr.IVR_MENU, ivr.IVR_MENU_REST].filter(
      (text) => typeof text === "string" && text.length > 0,
    );
    for (const text of texts) {
      for (const match of text.matchAll(/(?:press\s+)?(\d+)\s+(?:for|to)\s+([^,.;]+)/gi)) {
        add({
          resource_type: "ivr_branch",
          resource: `ivr:${match[1]}`,
          label: `Press ${match[1]}: ${match[2].trim()}`,
          notes: "discovered from IVR_MENU / IVR_MENU_REST",
        });
      }
    }
  } catch {
    // ignore
  }

  // Browser journeys from tests/workspace-browser files.
  try {
    const browserDir = path.join(repoRoot, "tests", "workspace-browser");
    for (const file of (await readdir(browserDir)).sort()) {
      if (!file.endsWith(".cjs") && !file.endsWith(".mjs")) continue;
      // browser.cjs is the shared Playwright helper (open/shot), not a runnable journey.
      if (file === "browser.cjs") continue;
      add({
        resource_type: "journey",
        resource: `journey:${file.replace(/\.(cjs|mjs)$/, "")}`,
        label: `Browser journey ${file}`,
        notes: "discovered from tests/workspace-browser",
      });
    }
  } catch {
    // ignore
  }

  return rows;
}

export async function generateCoverage(controller, { repoRoot = REPO_ROOT } = {}) {
  const rows = await buildInventory(repoRoot);
  const fingerprint = await computeConfigFingerprint(repoRoot);
  const commit = await currentCommit(repoRoot);
  const now = nowIso(controller.now());
  const summary = { generated: rows.length, inserted: 0, preserved: 0, stale: 0, fingerprint, commit };
  controller.store.tx(() => {
    const staleResult = controller.store.db
      .prepare(
        `update coverage set status = 'STALE', updated_at = ?
         where test_id <> 'inventory' and config_fingerprint is not null and config_fingerprint <> ?
           and status in ('PASSED', 'FAILED', 'PARTIAL')`,
      )
      .run(now, fingerprint);
    summary.stale = Number(staleResult.changes || 0);
    for (const row of rows) {
      const existing = controller.store.db
        .prepare("select * from coverage where resource = ? and test_id = 'inventory'")
        .get(row.resource);
      if (!existing) {
        controller.store.db
          .prepare(
            `insert into coverage (
              resource_type, resource, label, phone_number, agent_id, test_id, status, commit_sha,
              config_fingerprint, environment, tested_at, type, notes, reason, updated_at
            ) values (?, ?, ?, ?, ?, 'inventory', ?, ?, ?, 'static-inventory', ?, ?, ?, ?, ?)`,
          )
          .run(
            row.resource_type,
            row.resource,
            row.label,
            row.phone_number,
            row.agent_id,
            row.status,
            commit,
            fingerprint,
            now,
            row.type,
            row.notes,
            row.reason,
            now,
          );
        summary.inserted += 1;
        continue;
      }
      let status = existing.status;
      if (existing.status === "NOT_TESTED" && row.status !== "NOT_TESTED") {
        status = COVERAGE_STATUSES.includes(row.status) ? row.status : "NOT_TESTED";
      } else if (existing.resource_type === "phone_number" && row.status === "NOT_APPLICABLE") {
        status = "NOT_APPLICABLE";
      } else {
        summary.preserved += 1;
      }
      controller.store.db
        .prepare(
          `update coverage set resource_type = ?, label = ?, phone_number = ?, agent_id = ?, status = ?,
             commit_sha = ?, config_fingerprint = ?, type = ?, notes = ?, reason = coalesce(reason, ?), updated_at = ?
           where id = ?`,
        )
        .run(
          row.resource_type,
          row.label,
          row.phone_number,
          row.agent_id,
          status,
          existing.commit_sha || commit,
          fingerprint,
          row.type,
          row.notes,
          row.reason,
          now,
          existing.id,
        );
    }
  });
  controller.store.audit("controller", "coverage_generated", null, JSON.stringify(summary));
  return summary;
}

export async function currentCommit(repoRoot = REPO_ROOT) {
  try {
    const { execFileSync } = await import("node:child_process");
    return execFileSync("git", ["-C", repoRoot, "rev-parse", "--short", "HEAD"], { encoding: "utf8" }).trim();
  } catch {
    return "unknown";
  }
}

const STATUS_RANK = {
  FAILED: 9,
  BLOCKED: 8,
  STALE: 7,
  PARTIAL: 6,
  PASSED: 5,
  AWAITING_HUMAN_VERIFICATION: 4,
  RUNNING: 3,
  NOT_TESTED: 2,
  NOT_APPLICABLE: 1,
};

export function aggregateResourceStatus(rows) {
  if (rows.length === 0) return "NOT_TESTED";
  if (rows.every((r) => r.status === "NOT_APPLICABLE")) return "NOT_APPLICABLE";
  return rows
    .slice()
    .sort((a, b) => (STATUS_RANK[b.status] ?? 0) - (STATUS_RANK[a.status] ?? 0))[0].status;
}

export function summarizeCoverage(rows) {
  const byType = {};
  const byStatus = {};
  for (const row of rows) {
    byType[row.resource_type] = (byType[row.resource_type] || 0) + 1;
    byStatus[row.status] = (byStatus[row.status] || 0) + 1;
  }
  return { total: rows.length, byType, byStatus };
}

export function coverageText(rows) {
  const summary = summarizeCoverage(rows);
  const lines = [
    `Coverage rows: ${summary.total}`,
    "By type: " + Object.entries(summary.byType).map(([k, v]) => `${k}=${v}`).join(", "),
    "By status: " + Object.entries(summary.byStatus).map(([k, v]) => `${k}=${v}`).join(", "),
    "",
  ];
  const groups = new Map();
  for (const row of rows) {
    if (!groups.has(row.resource)) groups.set(row.resource, []);
    groups.get(row.resource).push(row);
  }
  for (const [, group] of [...groups.entries()].slice(0, 120)) {
    const row = group[0];
    const status = aggregateResourceStatus(group);
    lines.push(`${status.padEnd(28)} ${row.resource_type.padEnd(14)} ${row.resource} — ${row.label || ""}`);
  }
  if (groups.size > 120) lines.push(`... and ${groups.size - 120} more resources`);
  return lines.join("\n");
}
