import { checkWebhookSignature } from "../../../../../lib/webhook-guard.mjs";
import { ensureApp } from "../../../../../lib/center/app.mjs";
import { handleVoiceWebhook } from "../../../../../lib/center/webhooks.mjs";
import { logger } from "../../../../../lib/logger.mjs";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export async function POST(request) {
  const rawBody = await request.text();
  const verdict = checkWebhookSignature({ rawBody, headers: request.headers });
  if (!verdict.ok) {
    return Response.json({ error: "invalid_signature", reason: verdict.reason }, { status: 401 });
  }
  let event;
  try {
    event = JSON.parse(rawBody);
  } catch {
    return Response.json({ error: "invalid_json" }, { status: 400 });
  }
  try {
    const app = await ensureApp();
    const result = await handleVoiceWebhook(app, event);
    if (result?.ok === false) {
      return Response.json(
        { error: result.error || "webhook_processing_failed" },
        { status: result.status ?? 500 },
      );
    }
    return Response.json(
      { received: true, duplicate: Boolean(result.duplicate), verification: verdict.mode },
      { status: 200 },
    );
  } catch (error) {
    logger.error("voice_webhook_failed", {
      message: error.message,
      errorCode: error?.code ?? null,
      errorStatus: error?.status ?? null,
      errorName: error?.name ?? null,
    });
    return Response.json({ error: "webhook_processing_failed" }, { status: 500 });
  }
}
