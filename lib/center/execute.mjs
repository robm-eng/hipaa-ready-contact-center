import { createTelnyxClient } from "../telnyx-client.mjs";
import { publish } from "../events.mjs";
import { telnyxConfig } from "../mode.mjs";
import { defaultEnv } from "../env-default.mjs";
import { executeRelayCommand } from "./relay-commands.mjs";
import { assertCommandType } from "./command-types.mjs";
import { dispatchTelnyxCommand } from "./telnyx-commands.mjs";
import { copyDestinationRefusal, throwCopyRefusal } from "../copy-guard.mjs";
import { CALLING_NOT_SETUP_MESSAGE } from "../refusal-messages.mjs";

function executeLocalCommand(params) {
  if (params.type === "pushAccess") {
    const event = publish({
      type: "state",
      reason: "access",
      version: params.version ?? null,
      changed: Array.isArray(params.changed) ? params.changed : [],
      sessions: Array.isArray(params.sessions) ? params.sessions : [],
    });
    return {
      pushed: true,
      command: "pushAccess",
      version: event.version ?? null,
      changed: event.changed ?? [],
      sessions: event.sessions ?? [],
    };
  }
  const error = new Error(`local command not handled: ${params.type}`);
  error.code = "CENTER_UNKNOWN_COMMAND";
  error.status = 500;
  error.terminal = true;
  error.command = params.type;
  throw error;
}

function cloneJson(value) {
  return value === undefined ? undefined : JSON.parse(JSON.stringify(value));
}

function webhookUrl(kind, env = defaultEnv()) {
  const base = env?.APP_PUBLIC_URL?.trim();
  if (!base) return null;
  return `${base.replace(/\/$/, "")}/api/telnyx/${kind}/webhook`;
}

// Sends one saved outbox row exactly as saved: same body and v for relay
// bodies, same params and command_id for Telnyx commands. No rebuilding.
export async function executeSavedCommand(row, deps = {}) {
  if (!row || typeof row !== "object") {
    throw new TypeError("a saved command row is required");
  }
  if (row.kind === "relay_control" || row.kind === "relay_warm") {
    return executeRelayCommand(row, deps);
  }
  const params = row.params;
  if (!params || typeof params !== "object" || typeof params.type !== "string") {
    throw Object.assign(new Error("saved command is missing params"), {
      code: "CENTER_BAD_COMMAND",
      status: 500,
    });
  }
  const info = assertCommandType(params.type, { source: "execute" });
  if (info.kind === "local") {
    return executeLocalCommand(params);
  }
  const env = deps.env ?? defaultEnv();
  const saved = { row, deps, call: deps.call ? cloneJson(deps.call) : null };
  const liveConfig = telnyxConfig(env);
  const savedLiveReady = Boolean(
    deps.client ||
      (deps.liveReady !== undefined
        ? deps.liveReady
        : liveConfig.live && deps.settings?.connectionId && deps.settings?.fromNumber),
  );
  if (!deps.client && !savedLiveReady) {
    const explicitDemo = deps.mode === "demo" || deps.settings?.mode === "demo";
    if (explicitDemo) {
      return { simulated: true, command: params.type };
    }
    const missing = [];
    if (!liveConfig.apiKey) missing.push("TELNYX_API_KEY");
    if (!deps.settings?.connectionId) missing.push("TELNYX_CONNECTION_ID");
    if (!deps.settings?.fromNumber) missing.push("TELNYX_FROM_NUMBER");
    throw Object.assign(
      new Error(CALLING_NOT_SETUP_MESSAGE),
      {
        status: 503,
        code: "CENTER_NOT_CONFIGURED",
        missing: missing.length > 0 ? missing : ["TELNYX_API_KEY"],
      },
    );
  }
  // One copy gate before a dial leaves the Center: every outbound call,
  // callback and transfer-to-number is a dial command.
  if (params.type === "dial") {
    const copyDecision = copyDestinationRefusal(params.to, {
      env,
      usage: deps.copyUsage,
      kind: "dial",
      includesCurrentCall: true,
    });
    if (copyDecision) throwCopyRefusal(copyDecision);
  }
  const clientUsage = deps.copyUsage
    ? { ...deps.copyUsage, includesCurrentCall: true }
    : deps.copyUsage;
  const client =
    deps.client ?? createTelnyxClient({ env, copyUsage: clientUsage });
  const outcome = await dispatchTelnyxCommand(params, {
    row,
    deps,
    env,
    client,
    call: saved.call,
    settings: deps.settings ?? {},
    mode: liveConfig.mode,
    commandId: row.commandId,
    hook: webhookUrl("voice", env),
    now: Number.isFinite(Number(deps.now)) ? Number(deps.now) : Date.now(),
  });
  if (outcome?.skipped) {
    throw Object.assign(new Error(`${params.type} command was skipped`), {
      status: 409,
      code: "COMMAND_SKIPPED",
      command: params.type,
    });
  }
  return outcome;
}
