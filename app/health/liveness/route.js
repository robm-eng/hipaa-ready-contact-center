export const dynamic = "force-dynamic";

export async function GET() {
  return Response.json({ ok: true, status: "alive", service: "telnyx-voice-contact-center" });
}
