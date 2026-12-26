import test from "node:test";
import assert from "node:assert/strict";
import { readFile, readdir } from "node:fs/promises";
import path from "node:path";
import {
  ensureRuntime,
  getPublicState,
  resetRuntimeForTests,
  handleFaxWebhook,
  listFaxes,
  readFaxMedia,
  sendOutboundFax as runtimeSendOutboundFax,
} from "./helpers/center-harness.mjs";
import {
  createOutboundFaxRow,
  isFictional555Number,
  sendOutboundFax as engineSendOutboundFax,
} from "../lib/fax-engine.mjs";
import { sql } from "../lib/db.mjs";

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function walk(dir, files = []) {
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch (error) {
    if (error.code === "ENOENT") return files;
    throw error;
  }
  for (const entry of entries) {
    if (["node_modules", ".next", "next-build", "build", ".git", ".pglite", ".data"].includes(entry.name)) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) await walk(full, files);
    else files.push(full);
  }
  return files;
}

test("inbound fax media is encrypted at rest and opens inside the app without email", async () => {
  await resetRuntimeForTests();
  await ensureRuntime();
  const faxId = `fax_in_${Date.now()}`;
  const result = await handleFaxWebhook(
    {
      data: {
        id: `evt-${faxId}`,
        event_type: "fax.received",
        payload: {
          fax_id: faxId,
          from: "+14155550171",
          to: "+14155550190",
          page_count: 2,
        },
      },
    },
    { fetchMedia: false },
  );
  assert.equal(result.ok, true);
  const rows = await sql("select * from referral_faxes where fax_id = $1", [faxId]);
  assert.equal(rows[0].status, "received");
  assert.equal(rows[0].email_transit, false);
  assert.ok(rows[0].media_ciphertext, "media ciphertext stored");
  assert.equal(rows[0].media_ciphertext.includes("SAMPLE DOCUMENT"), false, "media is not stored in plaintext");
  const media = await readFaxMedia(rows[0].id);
  assert.match(Buffer.from(media.bytes).toString("utf8"), /SAMPLE DOCUMENT/);
});

test("state polls price the fax list from cache but still see fax changes", async () => {
  await resetRuntimeForTests();
  await ensureRuntime();
  const before = await getPublicState();
  const faxId = `fax_cache_${Date.now()}`;
  assert.equal(before.faxes.some((fax) => fax.fax_id === faxId), false);
  const received = await handleFaxWebhook(
    {
      data: {
        id: `evt-cache-${faxId}`,
        event_type: "fax.received",
        payload: {
          fax_id: faxId,
          from: "+14155550173",
          to: "+14155550190",
          page_count: 1,
        },
      },
    },
    { fetchMedia: false },
  );
  assert.equal(received.ok, true);
  const after = await getPublicState();
  assert.ok(after.faxes.some((fax) => fax.fax_id === faxId && fax.status === "received"));
});

test("outbound demo fax shows queued then delivered or failed status", async () => {
  await resetRuntimeForTests();
  await ensureRuntime();
  const delivered = await runtimeSendOutboundFax({
    to: "+14155550175",
    documentLabel: "Sample referral packet",
    simulateOutcome: "delivered",
  });
  assert.equal(delivered.ok, true);
  assert.equal(delivered.simulated, true);
  assert.equal(delivered.fax.status, "queued");
  assert.equal(delivered.fax.direction, "outbound");
  assert.equal(delivered.fax.document_label, "Sample referral packet");

  const failed = await runtimeSendOutboundFax({
    to: "+14155550176",
    documentLabel: "Signed order — fictional sample",
    simulateOutcome: "failed",
  });
  assert.equal(failed.fax.status, "queued");

  await sleep(1300);
  const faxes = await listFaxes();
  const deliveredRow = faxes.find((fax) => fax.fax_id === delivered.fax.fax_id);
  const failedRow = faxes.find((fax) => fax.fax_id === failed.fax.fax_id);
  assert.equal(deliveredRow.status, "delivered");
  assert.equal(failedRow.status, "failed");
  assert.equal(failedRow.failure_reason, "demo_receiver_busy");
  assert.ok(faxes.every((fax) => fax.email_transit === false));
});

test("outbound fax webhooks record queued, delivered, and failed states", async () => {
  await resetRuntimeForTests();
  await ensureRuntime();
  const deliveredId = `fax_wh_delivered_${Date.now()}`;
  const failedId = `fax_wh_failed_${Date.now()}`;
  await createOutboundFaxRow({
    faxId: deliveredId,
    to: "+14155550177",
    fromNumber: "+14155550190",
    documentLabel: "Sample referral packet",
  });
  await createOutboundFaxRow({
    faxId: failedId,
    to: "+14155550178",
    fromNumber: "+14155550190",
    documentLabel: "Discharge summary — sample",
  });
  await handleFaxWebhook({
    data: { id: `evt-q-${deliveredId}`, event_type: "fax.queued", payload: { fax_id: deliveredId } },
  });
  await handleFaxWebhook({
    data: { id: `evt-d-${deliveredId}`, event_type: "fax.delivered", payload: { fax_id: deliveredId } },
  });
  await handleFaxWebhook({
    data: {
      id: `evt-f-${failedId}`,
      event_type: "fax.failed",
      payload: { fax_id: failedId, failure_reason: "user_busy" },
    },
  });
  const rows = await sql(
    "select fax_id, status, failure_reason from referral_faxes where fax_id in ($1, $2)",
    [deliveredId, failedId],
  );
  const byId = Object.fromEntries(rows.map((row) => [row.fax_id, row]));
  assert.equal(byId[deliveredId].status, "delivered");
  assert.equal(byId[failedId].status, "failed");
  assert.equal(byId[failedId].failure_reason, "user_busy");
});

test("demo outbound fax accepts fictional 555 numbers only", async () => {
  await resetRuntimeForTests();
  await ensureRuntime();
  assert.equal(isFictional555Number("+14155550175"), true);
  await assert.rejects(
    () => runtimeSendOutboundFax({ to: "+14155520175", documentLabel: "Sample referral packet" }),
    /555/,
  );
});

test("live outbound fax without a fax application id shows a setup warning instead of crashing", async () => {
  const writes = [];
  const result = await engineSendOutboundFax({
    to: "+14155550175",
    documentLabel: "Sample referral packet",
    mediaUrl: "https://example.invalid/sample.pdf",
    env: { TELNYX_API_KEY: "test-key" },
    clientFactory: () => ({
      async sendFax(body) {
        writes.push(body);
        return { data: { fax_id: "should_not_send" } };
      },
    }),
  });
  assert.equal(result.ok, false);
  assert.match(result.warning, /TELNYX_FAX_APPLICATION_ID/);
  assert.equal(result.fax, undefined);
  assert.equal(writes.length, 0);
});

test("live outbound fax sends through the Telnyx Programmable Fax API client", async () => {
  await resetRuntimeForTests();
  await ensureRuntime();
  const calls = [];
  const providerId = `fax_provider_${Date.now()}`;
  const result = await engineSendOutboundFax({
    to: "+14155550175",
    documentLabel: "Sample referral packet",
    mediaUrl: "https://example.invalid/sample.pdf",
    env: {
      TELNYX_API_KEY: "test-key",
      TELNYX_FAX_APPLICATION_ID: "fax-app-1",
      TELNYX_FROM_NUMBER: "+14155550190",
      APP_PUBLIC_URL: "https://app.example.invalid",
    },
    clientFactory: () => ({
      async sendFax(body) {
        calls.push(body);
        return { data: { fax_id: providerId } };
      },
    }),
  });
  assert.equal(result.ok, true);
  assert.equal(result.simulated, false);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].connection_id, "fax-app-1");
  assert.equal(calls[0].from, "+14155550190");
  assert.equal(calls[0].to, "+14155550175");
  assert.equal(calls[0].media_url, "https://example.invalid/sample.pdf");
  assert.equal(calls[0].webhook_url, "https://app.example.invalid/api/telnyx/fax/webhook");
  assert.equal(result.fax.status, "queued");
  assert.equal(result.fax.direction, "outbound");
  assert.equal(result.fax.email_transit, false);
});

test("fax is never handed to email: no email transport or email_transit=true in app source or database", async () => {
  const forbidden = [
    "nodemailer",
    "sendgrid",
    "mailgun",
    "postmark",
    "smtp",
    "mailto:",
    "email_transit = true",
    "email_transit=true",
    "email_transit: true",
  ];
  const files = [];
  for (const dir of ["app", "components", "lib", "scripts"]) {
    await walk(dir, files);
  }
  files.push("package.json");
  const offenders = [];
  for (const file of files) {
    if (!/\.(js|jsx|mjs|json)$/.test(file)) continue;
    const text = (await readFile(file, "utf8")).toLowerCase();
    for (const needle of forbidden) {
      if (text.includes(needle)) offenders.push(`${file}: ${needle}`);
    }
  }
  assert.deepEqual(offenders, []);

  await resetRuntimeForTests();
  await ensureRuntime();
  const faxId = `fax_email_guard_${Date.now()}`;
  const row = await createOutboundFaxRow({
    faxId,
    to: "+14155550175",
    fromNumber: "+14155550190",
    documentLabel: "Sample referral packet",
  });
  await assert.rejects(() => sql("update referral_faxes set email_transit = true where id = $1", [row.id]));
});
