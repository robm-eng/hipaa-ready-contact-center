// Configurable customer branding for the IVR greeting and hold message.
// Stored in branding_settings (single row, id='default'). No PHI is allowed in
// branding text.
import { sql } from "./db.mjs";
import { assertNoLikelyPhi } from "./phi-guard.mjs";
import { writeAudit } from "./auth.mjs";

const DEFAULT_ID = "default";

export function defaultOrganizationName(env = typeof process !== "undefined" ? process.env : {}) {
  return String(env?.CONTACT_CENTER_NAME ?? "").trim() || "Contact Center";
}

export const DEFAULT_ORGANIZATION_NAME = defaultOrganizationName();

function httpError(message, status, code) {
  return Object.assign(new Error(message), { status, code });
}

export function shapeBranding(row) {
  const organizationName = String(row?.organization_name ?? DEFAULT_ORGANIZATION_NAME).trim() || DEFAULT_ORGANIZATION_NAME;
  return {
    id: row?.id ?? DEFAULT_ID,
    organization_name: organizationName,
    greeting: row?.greeting ? String(row.greeting) : null,
    updated_at: row?.updated_at ?? null,
  };
}

export function brandGreetingLine({ organizationName = DEFAULT_ORGANIZATION_NAME, greeting = null } = {}) {
  const custom = String(greeting ?? "").trim();
  if (custom) return custom;
  return `Thank you for calling ${String(organizationName || DEFAULT_ORGANIZATION_NAME).trim() || DEFAULT_ORGANIZATION_NAME}.`;
}

export function brandHoldMessage({ organizationName = DEFAULT_ORGANIZATION_NAME } = {}) {
  const name = String(organizationName || DEFAULT_ORGANIZATION_NAME).trim() || DEFAULT_ORGANIZATION_NAME;
  return `Thank you for calling ${name}. Please hold while we connect you with the next available representative.`;
}

export async function getBranding() {
  const rows = await sql("select * from branding_settings where id = $1", [DEFAULT_ID]).catch(() => []);
  if (rows[0]) return shapeBranding(rows[0]);
  await sql(
    "insert into branding_settings (id, organization_name, greeting) values ($1, $2, null) on conflict (id) do nothing",
    [DEFAULT_ID, DEFAULT_ORGANIZATION_NAME],
  ).catch(() => {});
  const stored = await sql("select * from branding_settings where id = $1", [DEFAULT_ID]).catch(() => []);
  return shapeBranding(stored[0] ?? { id: DEFAULT_ID, organization_name: DEFAULT_ORGANIZATION_NAME, greeting: null });
}

export async function updateBranding(input = {}, { actor = null } = {}) {
  const current = await getBranding();
  const nameRaw = input.organizationName ?? input.organization_name ?? current.organization_name;
  const name = String(nameRaw ?? "").trim();
  if (!name) throw httpError("Organization name is required", 400, "ORGANIZATION_NAME_REQUIRED");
  if (name.length > 80) throw httpError("Organization name is too long", 400, "ORGANIZATION_NAME_TOO_LONG");
  assertNoLikelyPhi(name, "Organization name");
  let greeting = input.greeting === undefined ? current.greeting : input.greeting;
  if (greeting !== null && greeting !== undefined) {
    greeting = String(greeting).trim();
    if (!greeting) greeting = null;
    if (greeting && greeting.length > 300) {
      throw httpError("Greeting is too long", 400, "GREETING_TOO_LONG");
    }
    if (greeting) assertNoLikelyPhi(greeting, "Greeting");
  } else {
    greeting = null;
  }
  const rows = await sql(
    `insert into branding_settings (id, organization_name, greeting, updated_at)
     values ($1, $2, $3, $4)
     on conflict (id) do update set
       organization_name = excluded.organization_name,
       greeting = excluded.greeting,
       updated_at = excluded.updated_at
     returning *`,
    [DEFAULT_ID, name, greeting, new Date().toISOString()],
  );
  await writeAudit({
    userId: actor?.id ?? null,
    role: actor?.role ?? null,
    action: "branding.updated",
    resource: DEFAULT_ID,
    detail: `Branding updated (organization=${name})`,
  });
  return shapeBranding(rows[0]);
}
