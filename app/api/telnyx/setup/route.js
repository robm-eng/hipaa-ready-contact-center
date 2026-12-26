import {
  pageAccess,
  requireViewer,
  requireAction,
  auditRequest,
  json,
  errorResponse,
} from "../../../../lib/viewer.mjs";
import { createTelnyxClient } from "../../../../lib/telnyx-client.mjs";
import { activeTestNumbers } from "../../../../lib/test-mode.mjs";
import { telnyxConfig } from "../../../../lib/mode.mjs";
import { saveTelnyxSettings } from "../../../../lib/settings.mjs";
import { ensureApp } from "../../../../lib/center/app.mjs";
import { validateStaffPhone } from "../../../../lib/staff-phone.mjs";
import { phoneSystemStatus } from "../../../../lib/phone-system.mjs";
import { logger } from "../../../../lib/logger.mjs";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

function refusedKey(error) {
  const status = Number(error?.status ?? 0);
  return status === 401 || status === 403;
}

function numberEntry(item) {
  return {
    id: item.id,
    phone_number: item.phone_number,
    status: item.status,
    connection_id: item.connection_id,
    connection_name: item.connection_name,
  };
}

function applicationEntry(item) {
  return {
    id: item.id,
    application_name: item.application_name || item.name || item.id,
    webhook_event_url: item.webhook_event_url || null,
  };
}

export async function GET(request) {
  const access = await pageAccess(request);
  if (access instanceof Response) return access;
  try {
    const config = telnyxConfig();
    const app = await ensureApp();
    const state = await app.ask("state", {
      ...access,
      questionAction: "settings:write",
    });
    const payload = {
      mode: config.mode,
      apiKeyConfigured: config.live,
      signatureEnforced: config.signatureEnforced,
      connectionId: state.snapshot.settings.connectionId || config.connectionId || "",
      fromNumber: state.snapshot.settings.fromNumber || config.fromNumber || "",
      autoRing: Boolean(state.snapshot.settings.autoRing),
      agentEndpoint: state.snapshot.settings.agentEndpoint || "",
      keyTest: null,
      phoneNumbers: [],
      callControlApplications: [],
      agentEndpointCheck: null,
      listsChecked: false,
      phoneSystem: phoneSystemStatus({ mode: config.mode }),
      warning: config.live
        ? config.signatureEnforced
          ? null
          : "TELNYX_PUBLIC_KEY is not set. Live mode fails closed and rejects unsigned webhooks until the public key is configured."
        : "TELNYX_API_KEY is not available in this environment. The desktop is running on sample data.",
    };

    const snapshot = state.snapshot;
    const savedEndpoint =
      snapshot.settings.agentEndpoint ||
      snapshot.agents.find((agent) => agent.id === "agt_maya")?.endpoint_value ||
      "";

    if (!config.live) {
      payload.phoneSystem = phoneSystemStatus({ mode: config.mode });
      payload.agentEndpointCheck = {
        endpoint: savedEndpoint,
        ...(await validateStaffPhone(savedEndpoint, { mode: "demo", testNumbers: activeTestNumbers() })),
      };
      return json(payload);
    }

    const client = createTelnyxClient();
    try {
      await client.testKey();
      payload.keyTest = { ok: true };
    } catch (error) {
      const refused = refusedKey(error);
      payload.keyTest = { ok: false, status: error.status ?? 0, detail: error.details || "key_test_failed" };
      payload.phoneSystem = phoneSystemStatus({
        mode: config.mode,
        keyRefused: refused,
        lookupFailed: !refused,
        supportContact: process.env.CC_SUPPORT_CONTACT,
      });
      return json(payload);
    }

    let numbers;
    let apps;
    try {
      [numbers, apps] = await Promise.all([
        client.listPhoneNumbers(),
        client.listCallControlApplications(),
      ]);
    } catch (error) {
      const refused = refusedKey(error);
      logger.warn("telnyx_setup_lookup_failed", { status: error?.status ?? 0 });
      payload.phoneSystem = phoneSystemStatus({
        mode: config.mode,
        keyRefused: refused,
        lookupFailed: !refused,
        signatureEnforced: config.signatureEnforced,
        connectionId: payload.connectionId,
        fromNumber: payload.fromNumber,
        supportContact: process.env.CC_SUPPORT_CONTACT,
      });
      return json(payload);
    }
    payload.listsChecked = true;
    payload.phoneNumbers = (numbers?.data ?? [])
      .filter((item) => !item.status || item.status === "active")
      .map(numberEntry);
    payload.callControlApplications = (apps?.data ?? []).map(applicationEntry);

    const lookupFailed = (error, stage) => {
      const refused = refusedKey(error);
      logger.warn(stage, { status: error?.status ?? 0 });
      payload.phoneSystem = phoneSystemStatus({
        mode: config.mode,
        keyRefused: refused,
        lookupFailed: !refused,
        signatureEnforced: config.signatureEnforced,
        connectionId: payload.connectionId,
        fromNumber: payload.fromNumber,
        supportContact: process.env.CC_SUPPORT_CONTACT,
      });
      return json(payload);
    };

    // The chosen number may sit beyond the listing pages; ask for it by
    // itself before deciding it is missing.
    if (
      payload.fromNumber &&
      !payload.phoneNumbers.some((item) => item.phone_number === payload.fromNumber)
    ) {
      try {
        const found = await client.findPhoneNumber(payload.fromNumber);
        const match = (found?.data ?? []).find(
          (item) => item && item.phone_number === payload.fromNumber,
        );
        if (match) payload.phoneNumbers.push(numberEntry(match));
      } catch (error) {
        return lookupFailed(error, "telnyx_setup_number_lookup_failed");
      }
    }

    // Likewise for the chosen application; a clear 404 means it is missing,
    // anything else leaves the status unknown.
    if (
      payload.connectionId &&
      !payload.callControlApplications.some((item) => item.id === payload.connectionId)
    ) {
      try {
        const found = await client.getCallControlApplication(payload.connectionId);
        const match = found?.data;
        if (match && match.id) payload.callControlApplications.push(applicationEntry(match));
      } catch (error) {
        if (Number(error?.status ?? 0) !== 404) {
          return lookupFailed(error, "telnyx_setup_application_lookup_failed");
        }
      }
    }

    payload.agentEndpointCheck = {
      endpoint: savedEndpoint,
      ...(await validateStaffPhone(savedEndpoint, {
        mode: "live",
        testNumbers: activeTestNumbers(),
        client,
        numbers: payload.phoneNumbers,
      })),
    };
    payload.phoneSystem = phoneSystemStatus({
      mode: config.mode,
      signatureEnforced: config.signatureEnforced,
      connectionId: payload.connectionId,
      fromNumber: payload.fromNumber,
      applications: payload.callControlApplications,
      numbers: payload.phoneNumbers,
      supportContact: process.env.CC_SUPPORT_CONTACT,
    });
    return json(payload);
  } catch (error) {
    logger.warn("telnyx_setup_failed", { message: error.message });
    return errorResponse(error);
  }
}

export async function POST(request) {
  const viewer = await requireViewer(request);
  if (viewer instanceof Response) return viewer;
  const denied = requireAction(viewer, "settings:write");
  if (denied) return denied;
  try {
    const body = await request.json();
    const state = await saveTelnyxSettings(body, viewer);
    await auditRequest(viewer, request, "settings.saved", body.agentId ?? "agt_maya", "telnyx settings saved");
    return json(state);
  } catch (error) {
    return errorResponse(error);
  }
}
