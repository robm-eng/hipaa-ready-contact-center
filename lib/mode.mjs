import { defaultEnv } from "./env-default.mjs";

export function telnyxConfig(env = defaultEnv()) {
  const apiKey = env.TELNYX_API_KEY?.trim() ?? "";
  const connectionId = env.TELNYX_CONNECTION_ID?.trim() ?? "";
  const fromNumber = env.TELNYX_FROM_NUMBER?.trim() ?? "";
  const publicKey = env.TELNYX_PUBLIC_KEY?.trim() ?? "";
  const faxApplicationId = env.TELNYX_FAX_APPLICATION_ID?.trim() ?? "";
  const messagingProfileId = env.TELNYX_MESSAGING_PROFILE_ID?.trim() ?? "";
  const live = Boolean(apiKey);
  return {
    live,
    mode: live ? "live" : "demo",
    apiKey,
    connectionId,
    fromNumber,
    publicKey,
    faxApplicationId,
    messagingProfileId,
    signatureEnforced: Boolean(publicKey),
  };
}

export function isLiveMode(env = defaultEnv()) {
  return telnyxConfig(env).live;
}

// Design previews and the feature console never run on a live site, whatever
// preview flags are set: hidden in live mode and in production builds.
export function hiddenOnLiveSite(env = defaultEnv()) {
  return isLiveMode(env) || env.NODE_ENV === "production";
}
