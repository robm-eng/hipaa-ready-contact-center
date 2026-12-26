import test from "node:test";
import assert from "node:assert/strict";
import { readFile, readdir } from "node:fs/promises";
import path from "node:path";
import { ensureRuntime, resetRuntimeForTests } from "./helpers/center-harness.mjs";
import { signedInCookie } from "./helpers/person.mjs";
import {
  CHECKLIST_ITEMS,
  FAX_LINE_COUNT,
  TOTAL_NUMBERS,
  buildSampleInventory,
  inventorySummary,
  isFictional555Number,
  listNumbers,
  updateChecklist,
} from "../lib/number-inventory.mjs";
import { GET as numbersGET, POST as numbersPOST } from "../app/api/numbers/route.js";

function postRequest(url, body, cookie) {
  return new Request(url, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...(cookie ? { cookie } : {}) },
    body: JSON.stringify(body),
  });
}

function getRequest(url, cookie) {
  return new Request(url, { headers: cookie ? { cookie } : {} });
}

async function walk(dir, files = []) {
  const entries = await readdir(dir, { withFileTypes: true });
  for (const entry of entries) {
    if (["node_modules", ".next", ".git", ".pglite"].includes(entry.name)) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) await walk(full, files);
    else files.push(full);
  }
  return files;
}

test("sample inventory has about 1,000 fictional 555 numbers with exactly 37 fax lines", async () => {
  const built = buildSampleInventory();
  assert.equal(built.length, TOTAL_NUMBERS);
  assert.equal(TOTAL_NUMBERS, 1000);
  assert.equal(FAX_LINE_COUNT, 37);
  assert.equal(new Set(built.map((row) => row.phone_number)).size, 1000);
  for (const row of built) {
    assert.equal(isFictional555Number(row.phone_number), true, `${row.phone_number} must be 555`);
  }
  const faxRows = built.filter((row) => row.use === "fax");
  assert.equal(faxRows.length, 37);
  for (const row of faxRows) {
    assert.equal(row.current_carrier, "SRFax");
    assert.match(row.target_application, /fax application/i);
    assert.match(row.target_application, /not email/i);
  }
  const otherRows = built.filter((row) => row.use !== "fax");
  assert.equal(otherRows.length, 963);
  assert.ok(otherRows.every((row) => row.use === "voice" || row.use === "sms"));
  assert.ok(otherRows.every((row) => row.current_carrier === "RingCentral"));

  await resetRuntimeForTests();
  await ensureRuntime();
  const rows = await listNumbers();
  assert.equal(rows.length, 1000);
  assert.equal(rows.filter((row) => row.use === "fax").length, 37);
  assert.equal(rows.filter((row) => row.use === "voice").length + rows.filter((row) => row.use === "sms").length, 963);
  assert.ok(rows.every((row) => isFictional555Number(row.phone_number)));
  const summary = await inventorySummary();
  assert.equal(summary.total, 1000);
  assert.equal(summary.fax, 37);
  assert.equal(summary.voice + summary.sms, 963);
});

test("numbers route returns the sample inventory, fax targeting, checklist, and PHI warning", async () => {
  await resetRuntimeForTests();
  await ensureRuntime();
  const cookie = await signedInCookie({ username: "numbers.read.admin", role: "admin" });
  const response = await numbersGET(getRequest("http://localhost/api/numbers", cookie));
  assert.equal(response.status, 200);
  const data = await response.json();
  assert.equal(data.numbers.length, 1000);
  assert.equal(data.summary.total, 1000);
  assert.equal(data.summary.fax, 37);
  assert.equal(data.numbers.filter((row) => row.use === "fax").length, 37);
  for (const row of data.numbers.filter((item) => item.use === "fax")) {
    assert.match(row.target_application, /fax application/i);
    assert.match(row.target_application, /not email/i);
  }
  assert.deepEqual(
    data.checklistItems.map((item) => item.key),
    ["letter_of_authorization", "billing_number_match", "requested_date", "post_port_test"],
  );
  assert.deepEqual(
    data.checklistItems.map((item) => item.label),
    ["Letter of authorization", "Billing number match", "Requested date", "Post-port test"],
  );
  assert.match(data.warning, /Number names and tags must not contain patient information/i);
});

test("demo checklist can be ticked and persists on the fictional row", async () => {
  await resetRuntimeForTests();
  await ensureRuntime();
  const cookie = await signedInCookie({
    username: "numbers.checklist.admin",
    role: "admin",
    staffId: "agt_maya",
  });
  const rows = await listNumbers();
  const target = rows[0];
  assert.equal(target.checklist_completed, 0);

  for (const item of CHECKLIST_ITEMS) {
    const response = await numbersPOST(
      postRequest("http://localhost/api/numbers", {
        action: "update-checklist",
        numberId: target.id,
        item: item.key,
        checked: true,
      }, cookie),
    );
    assert.equal(response.status, 200);
    const data = await response.json();
    assert.equal(data.ok, true);
    assert.equal(data.number.checklist[item.key], true);
  }

  const refreshed = (await listNumbers()).find((row) => row.id === target.id);
  assert.equal(refreshed.checklist_completed, 4);
  assert.deepEqual(refreshed.checklist, {
    letter_of_authorization: true,
    billing_number_match: true,
    requested_date: true,
    post_port_test: true,
  });

  // Unticking works too.
  const uncheck = await numbersPOST(
    postRequest("http://localhost/api/numbers", {
      action: "update-checklist",
      numberId: target.id,
      item: "post_port_test",
      checked: false,
    }, cookie),
  );
  const uncheckData = await uncheck.json();
  assert.equal(uncheckData.number.checklist.post_port_test, false);

  await assert.rejects(() => updateChecklist(target.id, "patient_name", true), /Unknown checklist item/);
  const invalid = await numbersPOST(
    postRequest("http://localhost/api/numbers", {
      action: "update-checklist",
      numberId: target.id,
      item: "patient_name",
      checked: true,
    }, cookie),
  );
  assert.equal(invalid.status, 400);
});

test("numbers routes never call a Telnyx porting API or any external network", async () => {
  await resetRuntimeForTests();
  await ensureRuntime();
  const cookie = await signedInCookie({ username: "numbers.network.admin", role: "admin" });
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => {
    throw new Error("unexpected external network call from the numbers tracker");
  };
  try {
    const getResponse = await numbersGET(getRequest("http://localhost/api/numbers", cookie));
    assert.equal(getResponse.status, 200);
    const rows = await listNumbers();
    const updateResponse = await numbersPOST(
      postRequest("http://localhost/api/numbers", {
        action: "update-checklist",
        numberId: rows[0].id,
        item: "letter_of_authorization",
        checked: true,
      }, cookie),
    );
    assert.equal(updateResponse.status, 200);

    const rejected = await numbersPOST(
      postRequest("http://localhost/api/numbers", { action: "submit-port", numberId: rows[0].id }, cookie),
    );
    assert.equal(rejected.status, 400);
    const rejectedBody = await rejected.json();
    assert.match(rejectedBody.error, /never submits a live port/i);
  } finally {
    globalThis.fetch = originalFetch;
  }

  const forbidden = [
    "/porting",
    "porting_orders",
    "port_orders",
    "portout",
    "createPort",
    "submitPort(",
    "api.telnyx.com",
  ];
  const offenders = [];
  for (const dir of ["app/api/numbers", "components/NumberPorting.jsx", "lib/number-inventory.mjs"]) {
    const stat = await readFile(dir, "utf8").catch(() => null);
    const files = stat !== null ? [dir] : await walk(dir);
    for (const file of files) {
      if (!/\.(js|jsx|mjs)$/.test(file)) continue;
      const text = await readFile(file, "utf8");
      for (const needle of forbidden) {
        if (text.includes(needle)) offenders.push(`${file}: ${needle}`);
      }
    }
  }
  assert.deepEqual(offenders, []);

  const moduleSource = await readFile("lib/number-inventory.mjs", "utf8");
  assert.equal(moduleSource.includes("telnyx-client"), false);
  const routeSource = await readFile("app/api/numbers/route.js", "utf8");
  assert.equal(routeSource.includes("telnyx-client"), false);
  assert.equal(routeSource.includes("sendMessage"), false);
  assert.equal(routeSource.includes("createTelnyxClient"), false);
});
