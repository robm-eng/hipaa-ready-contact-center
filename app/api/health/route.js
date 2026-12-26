import { processCopyId, processUpSeconds } from "../../../lib/process-copy.mjs";

export const dynamic = "force-dynamic";

export async function GET() {
  return Response.json({
    ok: true,
    service: "telnyx-voice-contact-center",
    copy: processCopyId,
    upSeconds: processUpSeconds(),
  });
}
