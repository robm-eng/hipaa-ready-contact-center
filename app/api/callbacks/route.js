import { pageAccess, json, errorResponse } from "../../../lib/viewer.mjs";
import { ensureApp } from "../../../lib/center/app.mjs";
import { pressRoute } from "../../../lib/press-route.mjs";

const CALLBACK_ACTIONS = new Set([
  "start",
  "claim",
  "decline",
  "reopen",
  "retry",
  "cancel",
  "close",
]);

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export async function GET(request) {
  const access = await pageAccess(request);
  if (access instanceof Response) return access;
  try {
    const app = await ensureApp();
    const callbacks = await app.ask("callbacks", access);
    return json({ callbacks });
  } catch (error) {
    return errorResponse(error);
  }
}

function refusalMessage(reason) {
  if (reason === "no_number") return "Enter a phone number with country code.";
  if (reason === "not_normal_us") return "Enter a normal US phone number.";
  return "Could not create the callback.";
}

export async function POST(request) {
  return pressRoute(request, ({ body }) => {
    const action = String(body.action ?? "");
    const callbackId = String(body.callbackId ?? "").trim();
    let event;
    let resourceId = callbackId || null;

    if (action === "create") {
      const lineId = String(body.lineId ?? body.queueId ?? "").trim();
      event = {
        type: "callbacks:create",
        phone: body.phone,
        name: body.name,
        reason: body.reason,
        lineId: lineId || null,
      };
    } else if (CALLBACK_ACTIONS.has(action)) {
      if (action === "start" || action === "claim") {
        event = { type: "callbacks:claim", callbackId, agentId: body.agentId };
      } else if (action === "decline") {
        event = { type: "callbacks:decline", callbackId, agentId: body.agentId };
      } else if (action === "reopen") {
        event = { type: "callbacks:reopen", callbackId };
      } else if (action === "retry") {
        event = { type: "callbacks:retry", callbackId, agentId: body.agentId };
      } else {
        const reason =
          String(body.reason ?? "").trim() || (action === "cancel" ? "cancelled" : "closed");
        event = { type: "callbacks:close", callbackId, reason };
      }
    } else {
      event = { type: "callbacks:unknown" };
    }

    const creates = event.type === "callbacks:create";
    return {
      permission: "callbacks:work",
      agentId: body.agentId ?? null,
      event,
      audit: (result) => {
        let resource = resourceId;
        if (creates) {
          resource = result.result?.callback?.id ?? null;
        }
        return { action: `callback.${action}`, resource, detail: "callback action" };
      },
      respond: (result) => {
        if (creates && result.result?.refused) {
          throw Object.assign(new Error(refusalMessage(result.result.refused)), { status: 400 });
        }
        return result.state;
      },
    };
  });
}
