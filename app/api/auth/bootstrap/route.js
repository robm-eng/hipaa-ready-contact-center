import { jsonResponse } from "../../../../lib/access-http.mjs";
import { ensureApp } from "../../../../lib/center/app.mjs";
import { ensurePeopleReady, hasActiveAdmin } from "../../../../lib/people.mjs";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export async function GET() {
  await ensurePeopleReady();
  const needs = !(await hasActiveAdmin());
  if (!needs) return jsonResponse({ ok: true, needs_first_admin: false });
  const app = await ensureApp();
  const lines = await app.ask("bootstrapLines", {});
  return jsonResponse({ ok: true, needs_first_admin: true, lines: lines ?? [] });
}
