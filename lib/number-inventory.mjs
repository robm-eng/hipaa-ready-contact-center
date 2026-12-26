import { sql } from "./db.mjs";

// Fictional inventory for the porting tracker. Every number is in the reserved
// 555 range. No function in this module calls a Telnyx porting API.
export const TOTAL_NUMBERS = 1000;
export const FAX_LINE_COUNT = 37;

export const FAX_TARGET_APPLICATION =
  "Telnyx Programmable Fax application — not email";
export const VOICE_TARGET_APPLICATION =
  "Telnyx Voice API Call Control application";
export const SMS_TARGET_APPLICATION = "Telnyx Messaging profile (U.S. SMS)";

export const NUMBER_NAME_WARNING =
  "Number names and tags must not contain patient information (PHI). Use generic labels such as Main line or Referral fax only.";

export const CHECKLIST_ITEMS = [
  { key: "letter_of_authorization", column: "checklist_loa", label: "Letter of authorization" },
  { key: "billing_number_match", column: "checklist_billing_match", label: "Billing number match" },
  { key: "requested_date", column: "checklist_requested_date", label: "Requested date" },
  { key: "post_port_test", column: "checklist_post_port_test", label: "Post-port test" },
];

const CHECKLIST_BY_KEY = new Map(CHECKLIST_ITEMS.map((item) => [item.key, item]));

const AREA_CODES = ["212", "312", "415", "617", "702", "305", "206", "404", "713", "602"];

// 37 fax lines spread across the 1,000-number sample inventory.
const FAX_INDEXES = new Set(
  Array.from({ length: FAX_LINE_COUNT }, (_, position) => position * 27),
);

export function isFictional555Number(value) {
  return /^\+1\d{3}555\d{4}$/.test(String(value ?? "").trim());
}

export function buildSampleInventory() {
  const rows = [];
  for (let index = 0; index < TOTAL_NUMBERS; index += 1) {
    const area = AREA_CODES[Math.floor(index / 100)];
    const line = String(index % 100).padStart(2, "0");
    const phoneNumber = `+1${area}55501${line}`;
    const isFax = FAX_INDEXES.has(index);
    const use = isFax ? "fax" : index % 2 === 0 ? "voice" : "sms";
    rows.push({
      id: `num_${String(index + 1).padStart(4, "0")}`,
      phone_number: phoneNumber,
      current_carrier: isFax ? "SRFax" : "RingCentral",
      use,
      target_application: isFax
        ? FAX_TARGET_APPLICATION
        : use === "voice"
          ? VOICE_TARGET_APPLICATION
          : SMS_TARGET_APPLICATION,
    });
  }
  return rows;
}

export async function ensureNumberInventorySeeded() {
  const existing = await sql("select count(*) as count from number_inventory").catch(() => [
    { count: 0 },
  ]);
  if ((existing[0]?.count ?? 0) > 0) return;
  const rows = buildSampleInventory();
  const chunkSize = 100;
  for (let start = 0; start < rows.length; start += chunkSize) {
    const chunk = rows.slice(start, start + chunkSize);
    const values = [];
    const params = [];
    chunk.forEach((row, rowIndex) => {
      const base = rowIndex * 5;
      values.push(
        `($${base + 1},$${base + 2},$${base + 3},$${base + 4},$${base + 5})`,
      );
      params.push(
        row.id,
        row.phone_number,
        row.current_carrier,
        row.use,
        row.target_application,
      );
    });
    await sql(
      `insert into number_inventory (id, phone_number, current_carrier, use, target_application)
       values ${values.join(",")}
       on conflict (id) do nothing`,
      params,
    );
  }
}

export async function resetNumberInventoryForTests() {
  await sql(
    `update number_inventory
     set checklist_loa = false,
         checklist_billing_match = false,
         checklist_requested_date = false,
         checklist_post_port_test = false,
         updated_at = $1`,
    [new Date().toISOString()],
  ).catch(() => {});
}

export function checklistForRow(row) {
  const checklist = {};
  for (const item of CHECKLIST_ITEMS) {
    checklist[item.key] = Boolean(row[item.column]);
  }
  return checklist;
}

function shapeRow(row) {
  const checklist = checklistForRow(row);
  const completed = CHECKLIST_ITEMS.filter((item) => checklist[item.key]).length;
  return {
    id: row.id,
    phone_number: row.phone_number,
    current_carrier: row.current_carrier,
    use: row.use,
    target_application: row.target_application,
    checklist,
    checklist_completed: completed,
    checklist_total: CHECKLIST_ITEMS.length,
  };
}

export async function listNumbers() {
  const rows = await sql(
    `select id, phone_number, current_carrier, use, target_application,
            checklist_loa, checklist_billing_match, checklist_requested_date, checklist_post_port_test
     from number_inventory
     order by phone_number asc`,
  );
  return rows.map(shapeRow);
}

export async function inventorySummary() {
  const rows = await sql(
    `select
       count(*) as total,
       coalesce(sum(case when use = 'fax' then 1 else 0 end), 0) as fax,
       coalesce(sum(case when use = 'voice' then 1 else 0 end), 0) as voice,
       coalesce(sum(case when use = 'sms' then 1 else 0 end), 0) as sms,
       coalesce(sum(case when checklist_loa = 1 and checklist_billing_match = 1 and checklist_requested_date = 1 and checklist_post_port_test = 1 then 1 else 0 end), 0) as checklist_complete
     from number_inventory`,
  );
  const row = rows[0] ?? {};
  return {
    total: row.total ?? 0,
    fax: row.fax ?? 0,
    voice: row.voice ?? 0,
    sms: row.sms ?? 0,
    checklist_complete: row.checklist_complete ?? 0,
  };
}

export async function getNumber(numberId) {
  const rows = await sql(
    `select id, phone_number, current_carrier, use, target_application,
            checklist_loa, checklist_billing_match, checklist_requested_date, checklist_post_port_test
     from number_inventory where id = $1`,
    [numberId],
  );
  return rows[0] ? shapeRow(rows[0]) : null;
}

// Demo tracker checklist only. This updates a checkbox on a fictional row and
// never contacts a carrier or Telnyx porting API.
export async function updateChecklist(numberId, itemKey, checked) {
  const item = CHECKLIST_BY_KEY.get(String(itemKey ?? "").trim().toLowerCase());
  if (!item) {
    throw Object.assign(
      new Error(
        `Unknown checklist item. Use one of: ${CHECKLIST_ITEMS.map((entry) => entry.key).join(", ")}`,
      ),
      { status: 400 },
    );
  }
  const rows = await sql(
    `update number_inventory
     set ${item.column} = $2, updated_at = $3
     where id = $1
     returning id, phone_number, current_carrier, use, target_application,
               checklist_loa, checklist_billing_match, checklist_requested_date, checklist_post_port_test`,
    [numberId, Boolean(checked), new Date().toISOString()],
  );
  if (!rows[0]) {
    throw Object.assign(new Error("Number not found in the sample inventory"), { status: 404 });
  }
  return shapeRow(rows[0]);
}
