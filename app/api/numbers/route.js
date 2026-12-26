import { requireViewer, requireAction, json, errorResponse } from "../../../lib/viewer.mjs";
import {
  CHECKLIST_ITEMS,
  NUMBER_NAME_WARNING,
  ensureNumberInventorySeeded,
  inventorySummary,
  listNumbers,
  updateChecklist,
} from "../../../lib/number-inventory.mjs";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export async function GET(request) {
  const viewer = await requireViewer(request);
  if (viewer instanceof Response) return viewer;
  const denied = requireAction(viewer, "state:full");
  if (denied) return denied;
  try {
    await ensureNumberInventorySeeded();
    return json({
      numbers: await listNumbers(),
      summary: await inventorySummary(),
      checklistItems: CHECKLIST_ITEMS.map(({ key, label }) => ({ key, label })),
      warning: NUMBER_NAME_WARNING,
    });
  } catch (error) {
    return errorResponse(error);
  }
}

export async function POST(request) {
  const viewer = await requireViewer(request);
  if (viewer instanceof Response) return viewer;
  const denied = requireAction(viewer, "lines:manage");
  if (denied) return denied;
  try {
    await ensureNumberInventorySeeded();
    const body = await request.json().catch(() => ({}));
    const action = body.action || (body.item || body.checklistItem ? "update-checklist" : "");

    if (action === "update-checklist") {
      const number = await updateChecklist(
        body.numberId ?? body.id,
        body.item ?? body.checklistItem,
        Boolean(body.checked),
      );
      return json({
        ok: true,
        number,
        summary: await inventorySummary(),
        warning: NUMBER_NAME_WARNING,
      });
    }

    return json(
      {
        error:
          "Unknown numbers action. This tracker only updates demo checklists and never submits a live port.",
      },
      400,
    );
  } catch (error) {
    return errorResponse(error);
  }
}
