import { checkWebhookSignature } from "../../../../../lib/webhook-guard.mjs";
import { handleFaxWebhook } from "../../../../../lib/faxes.mjs";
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
    const result = await handleFaxWebhook(event);
    return Response.json(
      { received: true, duplicate: Boolean(result.duplicate), verification: verdict.mode },
      { status: result.status ?? 200 },
    );
  } catch (error) {
    logger.error("fax_webhook_failed", { message: error.message });
    return Response.json({ error: "webhook_processing_failed" }, { status: 500 });
  }
}
