import { pressRoute } from "../../../lib/press-route.mjs";
import { ensureApp } from "../../../lib/center/app.mjs";
import { refreshTestRun } from "../../../lib/test-runs.mjs";
import { activeTestNumbers } from "../../../lib/test-mode.mjs";
import { telnyxConfig } from "../../../lib/mode.mjs";
import { createTelnyxClient } from "../../../lib/telnyx-client.mjs";
import { staffPhoneError, validateStaffPhone } from "../../../lib/staff-phone.mjs";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export async function POST(request) {
  return pressRoute(request, async ({ body }) => {
    await ensureApp();
    if (body.endpointType) {
      const config = telnyxConfig();
      await refreshTestRun();
      const check = await validateStaffPhone(body.endpointValue, {
        mode: config.mode,
        testNumbers: activeTestNumbers(),
        client: config.live ? createTelnyxClient() : null,
      });
      if (!check.ok) throw staffPhoneError(check.code, check.message);
    }
    if (body.status) {
      return {
        permission: "agent:own",
        agentId: body.agentId ?? null,
        event: {
          type: "agent.status",
          agentId: body.agentId,
          status: body.status,
        },
        audit: (result) => ({
          action: "agent.status_updated",
          resource: result.agentId,
          detail: `status=${body.status}`,
        }),
      };
    }
    if (!body.endpointType) {
      const error = new Error("No agent change requested");
      error.status = 400;
      throw error;
    }
    return {
      permission: "agent:own",
      agentId: body.agentId ?? null,
      event: {
        type: "call.setAgentEndpoint",
        agentId: body.agentId,
        endpointType: body.endpointType,
        endpointValue: body.endpointValue,
      },
      audit: (result) => ({
        action: "agent.endpoint_updated",
        resource: result.agentId,
        detail: `endpoint updated (${body.endpointType})`,
      }),
    };
  });
}
