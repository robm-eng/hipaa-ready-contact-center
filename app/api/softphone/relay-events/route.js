import { json, errorResponse } from "../../../../lib/viewer.mjs";
import { ensureApp } from "../../../../lib/center/app.mjs";
import { handleSoftphoneRelayEvent } from "../../../../lib/center/webhooks.mjs";
import { logger } from "../../../../lib/logger.mjs";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export async function POST(request) {
  const rawBody = await request.text();
  try {
    const app = await ensureApp();
    const result = await handleSoftphoneRelayEvent(app, {
      rawBody,
      timestamp: request.headers.get("x-cc-ts"),
      signature: request.headers.get("x-cc-sig"),
    });
    return json({ ok: true, duplicate: Boolean(result?.duplicate) });
  } catch (error) {
    const status = Number.isInteger(error?.status) ? error.status : 500;
    if (status >= 500) {
      logger.error("softphone_relay_event_failed", {
        status,
        code: error?.code ?? null,
      });
    }
    return errorResponse(error);
  }
}
