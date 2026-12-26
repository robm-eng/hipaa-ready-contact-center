import { updateBranding } from "./branding.mjs";
import { ensureApp } from "./center/app.mjs";
import { telnyxConfig } from "./mode.mjs";
import { staffPhoneError, validateStaffPhone } from "./staff-phone.mjs";
import { activeTestNumbers } from "./test-mode.mjs";
import { refreshTestRun } from "./test-runs.mjs";
import { createTelnyxClient } from "./telnyx-client.mjs";
import { withViewer } from "./viewer.mjs";

export async function saveBranding(input = {}, { actor = null, viewer = null } = {}) {
  const app = await ensureApp();
  const branding = await updateBranding(input, { actor });
  await app.submit(withViewer(viewer ?? (actor?.kind ? actor : null), {
    type: "settings.branding",
    organizationName: branding.organization_name,
    brandGreeting: branding.greeting,
  }));
  return branding;
}

export async function updateRoutingConfig(patch = {}, viewer = null) {
  const app = await ensureApp();
  await app.submit(withViewer(viewer, { type: "settings.routing", patch }));
  return app.ask("state", { viewer: { role: "admin" } });
}

export async function saveTelnyxSettings(patch = {}, viewer = null) {
  const app = await ensureApp();
  const current =
    (await app.ask("state", { viewer: { role: "admin" } })).snapshot?.settings ?? {};
  const next = {
    connectionId: patch.connectionId ?? current.connectionId ?? "",
    fromNumber: patch.fromNumber ?? current.fromNumber ?? "",
    autoRing: patch.autoRing ?? current.autoRing ?? false,
    agentEndpoint: patch.agentEndpoint ?? current.agentEndpoint ?? "",
  };
  if (patch.agentEndpoint !== undefined && String(next.agentEndpoint).trim()) {
    const config = telnyxConfig();
    await refreshTestRun();
    const check = await validateStaffPhone(next.agentEndpoint, {
      mode: config.mode,
      testNumbers: activeTestNumbers(),
      client: config.live ? createTelnyxClient() : null,
    });
    if (!check.ok) throw staffPhoneError(check.code, check.message);
  }
  const modeConfig = telnyxConfig();
  await app.submit(withViewer(viewer, {
    type: "settings.telnyx",
    agentId: patch.agentId || "agt_maya",
    next,
    mode: modeConfig.mode,
    requireAcceptance: patch.requireAcceptance ?? current.requireAcceptance ?? true,
  }));
  return app.ask("state", { viewer: { role: "admin" } });
}
