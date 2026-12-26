import { pressRoute } from "../../../lib/press-route.mjs";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export async function POST(request) {
  return pressRoute(request, ({ body }) => {
    if (body.action === "outbound") {
      return {
        permission: "call:own",
        agentId: body.agentId ?? null,
        pressAction: "outbound",
        event: {
          type: "call.startOutbound",
          input: {
            agentId: body.agentId ?? null,
            destination: body.destination,
            callerLabel: body.callerLabel,
            reason: body.reason,
          },
        },
        audit: (result) => ({
          action: "call.outbound",
          resource: result.result?.call?.id ?? null,
          detail: `agent=${result.agentId ?? ""} destination=${body.destination ?? ""}`,
        }),
      };
    }
    if (body.action === "simulate_inbound") {
      return {
        permission: "call:own",
        event: {
          type: "call.enqueueInbound",
          input: {
            queue_id: body.queueId,
            caller_label: body.callerLabel,
            caller_number: body.callerNumber,
            reason: body.reason,
          },
        },
        audit: (result) => ({
          action: "call.simulated_inbound",
          resource: result.result?.call?.id ?? null,
          detail: "demo simulate inbound",
        }),
      };
    }
    if (body.action === "answer" || body.action === "reject" || body.action === "decline") {
      return {
        permission: "call:own",
        agentId: body.agentId ?? null,
        pressAction: body.action === "answer" ? "answer" : null,
        event: {
          type: body.action === "answer" ? "call.answerQueued" : "call.rejectQueued",
          agentId: body.agentId ?? null,
          callId: body.callId,
        },
        audit: (result) => ({
          action: `call.${body.action}`,
          resource: body.callId ?? null,
          detail: `agent=${result.agentId ?? ""}`,
        }),
      };
    }
    throw Object.assign(new Error("Unknown call action"), { status: 400 });
  });
}
