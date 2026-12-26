import { requireViewer } from "../../../lib/viewer.mjs";
import { subscribe } from "../../../lib/events.mjs";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

// Server-sent invalidation only. No caller data, notes or snapshot is sent on
// the stream; the browser re-reads its own viewer-scoped /api/state.
export async function GET(request) {
  const viewer = await requireViewer(request);
  if (viewer instanceof Response) return viewer;

  const encoder = new TextEncoder();
  let unsubscribe = () => {};
  let heartbeat;
  let closed = false;

  const stream = new ReadableStream({
    start(controller) {
      const push = (chunk) => {
        if (closed) return;
        try {
          controller.enqueue(encoder.encode(chunk));
        } catch {
          closed = true;
        }
      };
      const send = (event) => {
        push(
          `data: ${JSON.stringify({
            type: event?.type || "state",
            reason: event?.reason || null,
            at: event?.at || null,
          })}\n\n`,
        );
      };
      send({ type: "hello" });
      unsubscribe = subscribe((event) => send(event));
      heartbeat = setInterval(() => push(": keepalive\n\n"), 15000);
    },
    cancel() {
      closed = true;
      unsubscribe();
      clearInterval(heartbeat);
    },
  });

  return new Response(stream, {
    headers: {
      "Content-Type": "text/event-stream",
      "Cache-Control": "private, no-store",
      "X-Accel-Buffering": "no",
      Connection: "keep-alive",
    },
  });
}
