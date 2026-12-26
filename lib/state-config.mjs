// Where every config-derived value in stateForViewer and the Center rules is
// known. The hosted Center actor only receives the settings built in
// actor-env.mjs (TELNYX_API_KEY and the declared shared values). Site-only
// secrets such as TELNYX_PUBLIC_KEY, TELNYX_FAX_APPLICATION_ID and
// TELNYX_MESSAGING_PROFILE_ID never reach the actor, so the Center answers
// only with Center-known values and the site fills the site-known ones at the
// app facade boundary.
import { defaultEnv } from "./env-default.mjs";
import { telnyxConfig } from "./mode.mjs";

export const STATE_CONFIG_SOURCES = Object.freeze({
  mode: "center: actor TELNYX_API_KEY (site has the same key for its own routes)",
  live: "center: actor TELNYX_API_KEY (faxSetup.live, messagingSetup.live and Center rule gates)",
  apiKeyConfigured: "center: actor TELNYX_API_KEY",
  liveReady: "center: actor TELNYX_API_KEY plus Center settings record connectionId and fromNumber",
  signatureEnforced: "site: TELNYX_PUBLIC_KEY (site function secret; absent from actor settings)",
  "faxSetup.applicationIdConfigured": "site: TELNYX_FAX_APPLICATION_ID (site secret; absent from actor settings)",
  "faxSetup.fromNumberConfigured": "center: Center settings record fromNumber (env fallback only in local Center)",
  "faxSetup.warning": "site: TELNYX_FAX_APPLICATION_ID (site secret)",
  "messagingSetup.profileConfigured": "site: TELNYX_MESSAGING_PROFILE_ID (site secret; absent from actor settings)",
  "messagingSetup.fromNumberConfigured": "center: Center settings record fromNumber (env fallback only in local Center)",
  "messagingSetup.warning": "site: TELNYX_MESSAGING_PROFILE_ID plus Center live/fromNumberConfigured",
  connectionId: "center: Center settings record connectionId (env only local import fallback)",
  fromNumber: "center: Center settings record fromNumber (env only local import fallback)",
});

export const CENTER_RULE_CONFIG_SOURCES = Object.freeze({
  "executeSavedCommand.mode/live": "center: actor TELNYX_API_KEY",
  "executeSavedCommand.liveReady": "center: actor TELNYX_API_KEY plus stored connectionId and fromNumber",
  "sendDeps.liveReady": "center: actor TELNYX_API_KEY plus stored connectionId and fromNumber",
  "webhooks.liveMode": "center: stored settings mode, else actor TELNYX_API_KEY",
  "questions.pressPart.mode": "center: actor TELNYX_API_KEY",
  "importLegacy.mode/connectionId/fromNumber": "center: explicit/local env fallback; stored settings take precedence",
});

// Only these state fields are computed from site-only secrets.
export const SITE_FILLED_STATE_FIELDS = Object.freeze([
  "signatureEnforced",
  "faxSetup.applicationIdConfigured",
  "faxSetup.warning",
  "messagingSetup.profileConfigured",
  "messagingSetup.warning",
]);

// Everything else stays owned by the Center response.
export const CENTER_OWNED_STATE_FIELDS = Object.freeze([
  "mode",
  "live",
  "apiKeyConfigured",
  "liveReady",
  "faxSetup.live",
  "faxSetup.fromNumberConfigured",
  "messagingSetup.live",
  "messagingSetup.fromNumberConfigured",
  "connectionId",
  "fromNumber",
]);

export function siteStateConfig(env = defaultEnv()) {
  const config = telnyxConfig(env);
  return {
    signatureEnforced: config.signatureEnforced,
    faxApplicationIdConfigured: Boolean(config.faxApplicationId),
    messagingProfileIdConfigured: Boolean(config.messagingProfileId),
  };
}

const FAX_WARNING =
  "Live mode is on, but TELNYX_FAX_APPLICATION_ID is missing. Outbound live fax will show a setup warning until a Programmable Fax application id is set.";
const MESSAGING_WARNING =
  "TELNYX_API_KEY is set, but neither TELNYX_MESSAGING_PROFILE_ID nor a from number is configured. Clinician texts stay in demo behavior until one is set.";

// Fills site-known state fields from the site environment and leaves every
// Center-owned value, stored setting and snapshot untouched.
export function applySiteStateConfig(state, env = defaultEnv()) {
  if (!state || typeof state !== "object" || Array.isArray(state)) return state;
  const site = siteStateConfig(env);
  const out = { ...state, signatureEnforced: site.signatureEnforced };
  if (state.faxSetup && typeof state.faxSetup === "object" && !Array.isArray(state.faxSetup)) {
    out.faxSetup = {
      ...state.faxSetup,
      applicationIdConfigured: site.faxApplicationIdConfigured,
      warning: site.faxApplicationIdConfigured ? null : FAX_WARNING,
    };
  }
  if (
    state.messagingSetup &&
    typeof state.messagingSetup === "object" &&
    !Array.isArray(state.messagingSetup)
  ) {
    const live =
      state.messagingSetup.live !== undefined
        ? Boolean(state.messagingSetup.live)
        : state.mode === "live";
    const fromNumberConfigured = Boolean(state.messagingSetup.fromNumberConfigured);
    out.messagingSetup = {
      ...state.messagingSetup,
      profileConfigured: site.messagingProfileIdConfigured,
      warning:
        live && !(site.messagingProfileIdConfigured || fromNumberConfigured)
          ? MESSAGING_WARNING
          : null,
    };
  }
  return out;
}
