import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { AUTHORITATIVE_REPO_ROOT, PATHS, REPO_ROOT } from "./config.mjs";
import {
  LiveTestGate,
  TelnyxGetOnlyClient,
  loadTelnyxKeyFromEnvFile,
  readLiveGate,
  redactRunnerOutput,
} from "./live-gate.mjs";
import { nowIso } from "./store.mjs";

export function localIntendedSummary() {
  try {
    const intended = JSON.parse(readFileSync(PATHS.intendedConfig, "utf8"));
    return {
      version: intended.version,
      numbers: (intended.numbers || []).length,
      applications: (intended.applications || []).length,
      assistants: (intended.assistants || []).length,
      roles: (intended.roles || []).length,
      testAssistants: (intended.assistants || []).filter((a) => a.classification === "test").length,
    };
  } catch {
    return { error: "intended config missing or invalid" };
  }
}

export async function reconcile(
  controller,
  {
    liveReadOnly = false,
    fetchImpl = fetch,
    envFile = path.join(AUTHORITATIVE_REPO_ROOT, ".env"),
    evidenceDir = PATHS.evidence,
  } = {},
) {
  const gateInfo = readLiveGate(PATHS.liveGate, controller.now());
  const gate = new LiveTestGate(PATHS.liveGate, controller.now);
  const intended = localIntendedSummary();
  const drift = [];
  const lines = [];

  lines.push(`Live-test gate: ${gateInfo.open ? "OPEN" : "CLOSED"} (${gateInfo.reason})`);
  lines.push(
    `Intended config v${intended.version}: ${intended.numbers} numbers, ${intended.applications} applications, ${intended.assistants} assistants (${intended.testAssistants} test-only), ${intended.roles} roles.`,
  );
  lines.push("No live calls, SMS, faxes, or Telnyx writes are performed by reconcile.");

  if (liveReadOnly) {
    // Only this dedicated runner reads the key, and only from the process
    // environment or the authoritative repo's .env. It is never printed.
    const key = process.env.TELNYX_API_KEY || loadTelnyxKeyFromEnvFile(envFile);
    if (!key) {
      lines.push("GET-only inventory skipped: no Telnyx key available to the dedicated runner.");
    } else {
      const client = new TelnyxGetOnlyClient({ apiKey: key, fetchImpl });
      const inv = await client.inventory();
      const redacted = redactRunnerOutput(inv);
      mkdirSync(evidenceDir, { recursive: true });
      const evidencePath = path.join(evidenceDir, `reconcile-${Date.now()}.json`);
      writeFileSync(
        evidencePath,
        JSON.stringify(
          {
            generated_at: nowIso(controller.now()),
            mode: "GET-only readonly",
            gate: gateInfo.open ? "open" : "closed",
            inventory: inv,
            redacted,
          },
          null,
          2,
        ),
      );
      lines.push(`GET-only inventory: ok=${inv.ok} numbers=${inv.numbers ?? "error"} applications=${inv.applications ?? "error"} call_control_apps=${inv.callControlApplications ?? "error"} assistants=${inv.assistants ?? "error"} active_calls=${inv.activeCalls ?? "error"}${inv.errors.length ? ` errors=${inv.errors.join(",")}` : ""}`);
      lines.push(`Redacted evidence: ${evidencePath}`);
      drift.push(...inv.errors.map((e) => `inventory endpoint failed: ${e}`));
      if (inv.activeCalls && inv.activeCalls > 0) drift.push(`active calls on account: ${inv.activeCalls} (not modified)`);
    }
  } else {
    lines.push("GET-only Telnyx inventory not run (pass --live-readonly to run the dedicated GET-only runner).");
  }

  // Local config/guard drift checks from code, no secrets.
  try {
    const envExample = readFileSync(path.join(REPO_ROOT, ".env.example"), "utf8");
    if (/TELNYX_PUBLIC_KEY is optional|Optional\. When set, webhook signatures are enforced/i.test(envExample)) {
      drift.push("D16: .env.example still describes permissive missing webhook key; live mode must fail closed.");
    }
  } catch {
    // ignore
  }
  try {
    const seed = readFileSync(path.join(REPO_ROOT, "lib", "seed-data.mjs"), "utf8");
    if (/\+1415555/.test(seed)) {
      drift.push("Demo 555 staff numbers are present in seed data; they must never be dialed in live mode (D11 dial-time guard).");
    }
  } catch {
    // ignore
  }
  const intendedConfig = (() => {
    try {
      return JSON.parse(readFileSync(PATHS.intendedConfig, "utf8"));
    } catch {
      return {};
    }
  })();
  for (const assistant of intendedConfig.assistants || []) {
    if (assistant.classification !== "production" && assistant.operationalCallPath) {
      drift.push(`Test assistant ${assistant.id} is marked in operational call path.`);
    }
  }

  if (drift.length) {
    lines.push("", "Configuration drift / open items:");
    for (const item of drift) lines.push(`- ${item}`);
  } else {
    lines.push("", "No local drift detected against intended configuration.");
  }
  const summary = lines.join("\n");
  controller.store.setMeta("reconcile_summary", summary);
  controller.store.audit("controller", "reconcile", null, summary.slice(0, 1000));
  return { summary, drift, intended, gate: gateInfo.open ? "open" : "closed", liveReadOnly };
}
