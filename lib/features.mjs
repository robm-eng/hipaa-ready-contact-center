// Server-side product feature flags. Every Phase 3 feature is off by default
// and must be explicitly enabled on the server. A disabled feature returns a
// 404 from its API routes so clients cannot assume it exists.

export const FEATURES = [
  {
    name: "recording",
    env: "CC_FEATURE_RECORDING",
    title: "Call recording with encrypted storage and retention",
  },
  {
    name: "ai_assistants",
    env: "CC_FEATURE_AI_ASSISTANTS",
    title: "Telnyx-hosted AI assistants and AI-to-human handoff",
  },
  {
    name: "unified_messaging",
    env: "CC_FEATURE_UNIFIED_MESSAGING",
    title: "Unified messaging workspace reusing the existing SMS code",
  },
  {
    name: "chat_email_channels",
    env: "CC_FEATURE_CHAT_EMAIL_CHANNELS",
    title: "Web chat and email channels with PHI use disabled",
  },
  {
    name: "customer_profile",
    env: "CC_FEATURE_CUSTOMER_PROFILE",
    title: "Customer profile with full interaction history",
  },
  {
    name: "onboarding",
    env: "CC_FEATURE_ONBOARDING",
    title: "Onboarding and deployment guide with configuration checks",
  },
];

const BY_NAME = new Map(FEATURES.map((feature) => [feature.name, feature]));

function truthy(value) {
  const raw = String(value ?? "").trim().toLowerCase();
  return raw === "1" || raw === "true" || raw === "yes" || raw === "on";
}

export function featureDefinition(name) {
  return BY_NAME.get(name) ?? null;
}

export function featureEnabled(name, env = process.env) {
  const definition = BY_NAME.get(name);
  if (!definition) return false;
  return truthy(env[definition.env]);
}

export function featureFlags(env = process.env) {
  return Object.fromEntries(FEATURES.map((feature) => [feature.name, featureEnabled(feature.name, env)]));
}

export function featureDisabledResponse(name) {
  const definition = BY_NAME.get(name);
  return Response.json(
    {
      error: definition ? `${definition.title} is disabled on this server.` : "Feature disabled",
      code: "FEATURE_DISABLED",
      feature: name,
    },
    { status: 404, headers: { "Cache-Control": "private, no-store" } },
  );
}

// Returns null when enabled, or a 404 Response when disabled.
export function requireFeature(name, env = process.env) {
  if (!BY_NAME.has(name)) throw new Error(`Unknown feature: ${name}`);
  if (featureEnabled(name, env)) return null;
  return featureDisabledResponse(name);
}

// Library-level guard used by feature modules so direct calls also respect the
// server-side flag (not only HTTP routes).
export function assertFeature(name, env = process.env) {
  if (!BY_NAME.has(name)) throw new Error(`Unknown feature: ${name}`);
  if (featureEnabled(name, env)) return;
  const definition = BY_NAME.get(name);
  throw Object.assign(new Error(`${definition.title} is disabled on this server.`), {
    status: 404,
    code: "FEATURE_DISABLED",
    feature: name,
  });
}
