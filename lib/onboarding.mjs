// Onboarding and deployment guide with configuration checks.
// Off by default behind the `onboarding` server-side flag.
// Progress lives in onboarding_steps. Checks report booleans only and never
// include secret values.
import { sql } from "./db.mjs";
import { assertFeature, featureFlags, FEATURES } from "./features.mjs";
import { checkStorageReadiness } from "./db.mjs";
import { telnyxConfig } from "./mode.mjs";
import { operatorPassword } from "./operator-gate.mjs";
import { writeAudit } from "./auth.mjs";

function httpError(message, status, code) {
  return Object.assign(new Error(message), { status, code });
}

export const ONBOARDING_STEPS = [
  {
    id: "set_operator_password",
    title: "Set the operator password",
    detail: "Set CC_OPERATOR_PASSWORD (and CC_SESSION_SECRET) as server secrets. Never commit them to the repo.",
  },
  {
    id: "confirm_database",
    title: "Confirm durable storage",
    detail: "Use a SQLite file path or Edge SQLDB. The in-memory database is for tests only and loses data on restart.",
  },
  {
    id: "configure_public_key",
    title: "Configure the Telnyx webhook public key",
    detail: "Set TELNYX_PUBLIC_KEY so live webhooks are signature verified. Unsigned live webhooks fail closed without it.",
  },
  {
    id: "configure_voice",
    title: "Configure Voice API Call Control",
    detail: "Set TELNYX_API_KEY, TELNYX_CONNECTION_ID, and TELNYX_FROM_NUMBER. Staff audio stays on an external phone or SIP endpoint.",
  },
  {
    id: "configure_webhooks",
    title: "Point Telnyx webhooks at public HTTPS URLs",
    detail: "Voice, fax, and messaging webhooks must be reachable over public HTTPS. Signed webhook POSTs bypass the login wall.",
  },
  {
    id: "save_staff_phones",
    title: "Save reachable staff phone numbers",
    detail: "Every agent needs a real phone a person answers. Evaluation fixtures and sample 555 numbers are rejected in live mode.",
  },
  {
    id: "enable_features",
    title: "Enable product features deliberately",
    detail: "Recording, AI assistants, unified messaging, chat/email, customer profile, reporting, and onboarding are off unless their server flag is set.",
  },
  {
    id: "compliance_review",
    title: "Review the healthcare compliance boundary",
    detail: "The app is not HIPAA-certified. Telnyx compute is not covered without a signed addendum; use fictional data on hosted previews; confirm chat/email eligibility with Telnyx in writing.",
  },
  {
    id: "run_human_checklist",
    title: "Complete the human verification checklist",
    detail: "A machine cannot confirm audio quality, ringer audibility, or that a real phone rang. Complete cc-swarm/reports/HUMAN_CHECKLIST.md.",
  },
];

const STEP_IDS = new Set(ONBOARDING_STEPS.map((step) => step.id));

export const ONBOARDING_GUIDE = [
  {
    section: "1. Storage",
    body: "Use a durable SQLite file (CC_LOCAL_DB_PATH) locally or Edge SQLDB when hosted. Migrations run automatically on first query.",
  },
  {
    section: "2. Server secrets",
    body: "Set CC_OPERATOR_PASSWORD, CC_SESSION_SECRET, TELNYX_API_KEY, TELNYX_PUBLIC_KEY, TELNYX_CONNECTION_ID, TELNYX_FROM_NUMBER, TELNYX_FAX_APPLICATION_ID, and TELNYX_MESSAGING_PROFILE_ID as server-side secrets. They are never written to the repo or shown in this guide.",
  },
  {
    section: "3. Webhooks",
    body: "Create Call Control, Fax, and Messaging webhooks that point at https://<host>/api/telnyx/voice/webhook, /api/telnyx/fax/webhook, and /api/telnyx/messaging/webhook. Signed webhook POSTs are the only routes that bypass the login wall.",
  },
  {
    section: "4. Staff endpoints",
    body: "The browser is a control screen only. Audio runs on each agent's external phone or SIP endpoint through Voice API Call Control. Save a reachable phone per agent in Setup; fixtures and sample numbers are refused in live mode.",
  },
  {
    section: "5. Features",
    body: "Turn on features one at a time with CC_FEATURE_* environment variables. Every feature is off by default and returns 404 when disabled.",
  },
  {
    section: "6. Verification",
    body: "Run npm test and npm run build. Live calls, SMS, and fax require the owner's live-test gate (cc-swarm/live-test.json). Complete the human checklist for audio and ringer checks.",
  },
];

export async function getOnboardingState({ env = process.env } = {}) {
  assertFeature("onboarding");
  const config = telnyxConfig(env);
  const storage = await checkStorageReadiness(env);
  const completedRows = await sql("select id, completed_by, completed_at from onboarding_steps");
  const completed = new Map(completedRows.map((row) => [row.id, row]));

  const checks = [
    {
      id: "storage",
      label: "Durable database",
      status: storage.ok ? "pass" : "fail",
      detail: storage.ok
        ? `Using ${storage.kind}.`
        : `Database is ${storage.kind}; data will be lost on restart. Set CC_LOCAL_DB_PATH or use Edge SQLDB.`,
    },
    {
      id: "operator_password",
      label: "Operator password",
      status: operatorPassword(env) ? "pass" : "warn",
      detail: operatorPassword(env)
        ? "An operator password is set."
        : "CC_OPERATOR_PASSWORD is not set. Only local loopback development is allowed without it.",
    },
    {
      id: "session_secret",
      label: "Session signing secret",
      status: String(env.CC_SESSION_SECRET ?? "").trim() ? "pass" : "warn",
      detail: String(env.CC_SESSION_SECRET ?? "").trim()
        ? "CC_SESSION_SECRET is set."
        : "CC_SESSION_SECRET is not set. User session tokens fall back to the operator password; set a dedicated secret for production.",
    },
    {
      id: "webhook_signature",
      label: "Webhook signature verification",
      status: config.live ? (config.signatureEnforced ? "pass" : "fail") : config.signatureEnforced ? "pass" : "warn",
      detail: config.signatureEnforced
        ? "TELNYX_PUBLIC_KEY is set; webhook signatures are verified."
        : config.live
          ? "Live mode without TELNYX_PUBLIC_KEY fails closed: every webhook is rejected until the public key is set."
          : "Demo mode without TELNYX_PUBLIC_KEY accepts unsigned demo webhooks. Live mode fails closed until the public key is set.",
    },
    {
      id: "telnyx_api_key",
      label: "Telnyx API key",
      status: config.live ? "pass" : "warn",
      detail: config.live ? "TELNYX_API_KEY is configured; live mode is on." : "TELNYX_API_KEY is not set. Demo mode is active.",
    },
    {
      id: "voice_connection",
      label: "Voice API connection",
      status: config.live ? (config.connectionId && config.fromNumber ? "pass" : "warn") : "warn",
      detail:
        config.live && config.connectionId && config.fromNumber
          ? "TELNYX_CONNECTION_ID and TELNYX_FROM_NUMBER are configured."
          : config.live
            ? "Live mode needs both TELNYX_CONNECTION_ID and TELNYX_FROM_NUMBER."
            : "Demo mode uses the fictional sample number.",
    },
    {
      id: "fax_application",
      label: "Fax application",
      status: config.faxApplicationId ? "pass" : "warn",
      detail: config.faxApplicationId
        ? "TELNYX_FAX_APPLICATION_ID is configured."
        : "TELNYX_FAX_APPLICATION_ID is not set; live outbound fax will show a setup warning.",
    },
    {
      id: "messaging_profile",
      label: "Messaging profile",
      status: config.messagingProfileId ? "pass" : "warn",
      detail: config.messagingProfileId
        ? "TELNYX_MESSAGING_PROFILE_ID is configured."
        : "TELNYX_MESSAGING_PROFILE_ID is not set; live SMS stays in demo behavior.",
    },
    {
      id: "public_base_url",
      label: "Public webhook base URL",
      status: String(env.CC_PUBLIC_BASE_URL ?? "").trim() ? "pass" : "warn",
      detail: String(env.CC_PUBLIC_BASE_URL ?? "").trim()
        ? "CC_PUBLIC_BASE_URL is set for webhook configuration."
        : "Set CC_PUBLIC_BASE_URL to document the public HTTPS host used by Telnyx webhooks.",
    },
  ];

  const steps = ONBOARDING_STEPS.map((step) => {
    const row = completed.get(step.id);
    return {
      ...step,
      completed: Boolean(row),
      completed_by: row?.completed_by ?? null,
      completed_at: row?.completed_at ?? null,
    };
  });

  const flags = featureFlags(env);
  return {
    checks,
    steps,
    features: FEATURES.map((feature) => ({
      name: feature.name,
      title: feature.title,
      enabled: Boolean(flags[feature.name]),
      env: feature.env,
    })),
    guide: ONBOARDING_GUIDE,
    summary: {
      checksPassed: checks.filter((check) => check.status === "pass").length,
      checksWarned: checks.filter((check) => check.status === "warn").length,
      checksFailed: checks.filter((check) => check.status === "fail").length,
      stepsCompleted: steps.filter((step) => step.completed).length,
      stepsTotal: steps.length,
      featuresEnabled: Object.values(flags).filter(Boolean).length,
      featuresTotal: FEATURES.length,
    },
    boundaries: [
      "Never call this app HIPAA-compliant or HIPAA-certified.",
      "Telnyx WebRTC and mobile Voice SDKs are not eligible and are not used. Browser audio is limited to the incoming-call ringer.",
      "Telnyx compute services are not covered by the Telnyx BAA without a signed addendum; use fictional data on hosted previews.",
      "Web chat and email channels are built with PHI use disabled pending written confirmation from Telnyx.",
    ],
  };
}

export async function completeOnboardingStep(stepId, { actor = null } = {}) {
  assertFeature("onboarding");
  if (!STEP_IDS.has(stepId)) throw httpError("Unknown onboarding step", 404, "ONBOARDING_STEP_NOT_FOUND");
  const existing = await sql("select id from onboarding_steps where id = $1", [stepId]);
  if (!existing[0]) {
    await sql("insert into onboarding_steps (id, completed_by) values ($1, $2)", [stepId, actor?.id ?? null]);
  }
  await writeAudit({
    userId: actor?.id ?? null,
    role: actor?.role ?? null,
    action: "onboarding.step_completed",
    resource: stepId,
    detail: `Onboarding step ${stepId} marked complete`,
  });
  return (await getOnboardingState({ env: process.env })).steps.find((step) => step.id === stepId);
}

export async function reopenOnboardingStep(stepId, { actor = null } = {}) {
  assertFeature("onboarding");
  if (!STEP_IDS.has(stepId)) throw httpError("Unknown onboarding step", 404, "ONBOARDING_STEP_NOT_FOUND");
  await sql("delete from onboarding_steps where id = $1", [stepId]);
  await writeAudit({
    userId: actor?.id ?? null,
    role: actor?.role ?? null,
    action: "onboarding.step_reopened",
    resource: stepId,
    detail: `Onboarding step ${stepId} reopened`,
  });
  return (await getOnboardingState({ env: process.env })).steps.find((step) => step.id === stepId);
}
