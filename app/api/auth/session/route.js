import { requireViewer, json } from "../../../../lib/viewer.mjs";
import { viewerPermissions, roleRecord } from "../../../../lib/access.mjs";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export async function GET(request) {
  const viewer = await requireViewer(request);
  if (viewer instanceof Response) return viewer;
  return json({
    viewer: {
      id: viewer.id ?? null,
      name: viewer.name ?? "Signed-in viewer",
      kind: viewer.kind ?? "unknown",
      role: viewer.role ?? "admin",
      role_name:
        viewer.role_name || roleRecord([], viewer.role)?.name || viewer.role || "Admin",
      permissions: viewerPermissions(viewer),
      agentId: viewer.agentId ?? null,
    },
  });
}
