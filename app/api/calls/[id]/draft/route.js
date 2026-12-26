import { pressRoute } from "../../../../../lib/press-route.mjs";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

// Save a call note draft so refreshing the page does not lose it. Notes are
// never written to logs or response error text.
export async function POST(request, { params }) {
  const { id } = await params;
  return pressRoute(request, ({ body }) => {
    const deleting = body?.delete === true;
    return {
      permission: "call:own",
      agentId: body?.agentId ?? null,
      event: deleting
        ? { type: "draft.delete", callId: id }
        : {
            type: "draft.save",
            callId: id,
            notes: body?.notes,
            outcome: body?.outcome,
          },
      audit: (result) => ({
        action: deleting ? "call.draft_deleted" : "call.draft_saved",
        resource: id,
        detail: `agent=${result.agentId ?? ""}`,
      }),
      respond: (result) => ({
        draft: result.result?.draft ?? null,
        drafts: result.state?.drafts ?? [],
      }),
    };
  });
}
