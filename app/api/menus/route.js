import {
  pageAccess,
  requireViewer,
  requireAction,
  withViewer,
  auditRequest,
  json,
  errorResponse,
} from "../../../lib/viewer.mjs";
import { readJsonBodyOrError } from "../../../lib/access-http.mjs";
import { ensureApp } from "../../../lib/center/app.mjs";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const ACTIONS = {
  saveDraft: {
    type: "menu.saveDraft",
    audit: "menu.save_draft",
    detail: (result) => `version ${result.version} draft saved`,
  },
  discardDraft: {
    type: "menu.discardDraft",
    audit: "menu.discard_draft",
    detail: (result) => `version ${result.version} draft discarded`,
  },
  publish: {
    type: "menu.publish",
    audit: "menu.publish",
    detail: (result) => `version ${result.version} published`,
  },
  putBack: {
    type: "menu.putBack",
    audit: "menu.put_back",
    detail: (result) => `version ${result.version} put back from version ${result.from}`,
  },
};

export async function GET(request) {
  const access = await pageAccess(request);
  if (access instanceof Response) return access;
  try {
    const app = await ensureApp();
    const view = await app.ask("menus", { ...access, questionAction: "state:full" });
    return json(view);
  } catch (error) {
    return errorResponse(error);
  }
}

export async function POST(request) {
  const viewer = await requireViewer(request);
  if (viewer instanceof Response) return viewer;
  const denied = requireAction(viewer, "routing:write");
  if (denied) return denied;
  const parsed = await readJsonBodyOrError(request);
  if (parsed.response) return parsed.response;
  const body = parsed.body;
  const action = String(body.action ?? "").trim();
  const spec = Object.hasOwn(ACTIONS, action) ? ACTIONS[action] : null;
  if (!spec) return json({ error: "Unknown menu action." }, 400);
  const number = String(body.number ?? "").trim();
  try {
    const app = await ensureApp();
    const event = {
      type: spec.type,
      number,
      rev: body.rev,
      ...(action === "saveDraft" ? { content: body.content } : {}),
      ...(action === "putBack" ? { version: body.version } : {}),
    };
    event.actor = {
      id: viewer.id ?? null,
      name: viewer.name ?? "Signed-in viewer",
    };
    if (body.eventId !== undefined && body.eventId !== null && String(body.eventId) !== "") {
      event.id = String(body.eventId);
    }
    const turn = await app.submit(withViewer(viewer, event));
    const result = turn?.result;
    if (result?.denied) {
      return json({ error: "You do not have permission to change the menu." }, 403);
    }
    if (result && result.ok === false) {
      if (result.code === "stale") return json({ error: result.error }, 409);
      if (result.code === "problems") {
        return json(
          {
            error: result.error ?? "Fix the problems with this menu first.",
            problems: result.problems ?? [],
          },
          400,
        );
      }
      if (
        result.code === "unknown_number" ||
        result.code === "no_draft" ||
        result.code === "unknown_version"
      ) {
        return json({ error: result.error ?? "That menu was not found." }, 404);
      }
      return json({ error: result.error ?? "Could not change the menu." }, 400);
    }
    if (!turn?.duplicate) {
      await auditRequest(viewer, request, spec.audit, number, spec.detail(result ?? {}));
    }
    const view = await app.ask("menus", { viewer, questionAction: "routing:write" });
    const updated = (view?.numbers ?? []).find((item) => item.number === number) ?? null;
    return json({ number: updated });
  } catch (error) {
    return errorResponse(error);
  }
}
