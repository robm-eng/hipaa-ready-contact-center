import { readyApp } from "./center/app.mjs";
import { seedFaxes } from "./fax-store.mjs";
import { logger } from "./logger.mjs";
import { ensureNumberInventorySeeded } from "./number-inventory.mjs";
import { ensurePatientRecordsSeeded } from "./patient-messaging.mjs";
import { reconcileWithTelnyx } from "./reconcile.mjs";
import { runRetention } from "./retention.mjs";
import { refreshTestRun, settleTestRun } from "./test-runs.mjs";
import { pruneWebhookEvents, startWebhookCleanupTicker } from "./webhook-cleanup.mjs";
import { defaultEnv } from "./env-default.mjs";
import { copyOfLive } from "./copy-guard.mjs";

function startTestRunSettleTicker() {
  let stopped = false;
  let timer = null;
  let runs = 0;
  const schedule = () => {
    if (stopped) return;
    timer = setTimeout(async () => {
      const retryCleanup = runs % 30 === 0;
      runs += 1;
      await settleTestRun(Date.now(), { retryCleanup }).catch((error) =>
        logger.warn("test_run_settle_failed", { message: error?.message || "failed" }),
      );
      if (!stopped) schedule();
    }, 2000);
    if (typeof timer.unref === "function") timer.unref();
  };
  schedule();
  return () => {
    stopped = true;
    if (timer) clearTimeout(timer);
    timer = null;
  };
}

// Startup housekeeping that used to live inside the runtime singleton. Runs
// once per opened app; slow work stays out of call turns.
export async function runStartup(app) {
  const copy = copyOfLive(defaultEnv());
  // A test copy turns off unconstrained automatic account actions: test-run
  // cleanup/refresh, restart reconciliation, and the test-run settle ticker.
  if (!copy) {
    await refreshTestRun().catch((error) =>
      logger.warn("test_run_refresh_failed", { message: error.message }),
    );
    await settleTestRun().catch((error) =>
      logger.warn("test_run_settle_failed", { message: error.message }),
    );
  }
  await runRetention(Date.now(), { app, skipEnsure: true }).catch((error) =>
    logger.warn("retention_failed", { message: error.message }),
  );
  await seedFaxes().catch((error) =>
    logger.warn("fax_seeding_failed", { message: error.message }),
  );
  await ensurePatientRecordsSeeded().catch((error) =>
    logger.warn("patient_seeding_failed", { message: error.message }),
  );
  await ensureNumberInventorySeeded().catch((error) =>
    logger.warn("number_seeding_failed", { message: error.message }),
  );
  const settings =
    (await app.ask("state", { viewer: { role: "admin" } })).snapshot?.settings ?? {};
  if (!copy && settings.mode === "live" && settings.connectionId) {
    await reconcileWithTelnyx(app).catch(() => {});
  }
  const stopCleanup = startWebhookCleanupTicker(app);
  const stopSettle = copy ? () => {} : startTestRunSettleTicker();
  const kickoff = setTimeout(() => {
    pruneWebhookEvents(Date.now(), { maxBatches: 20, waitMs: 250, app }).catch((error) =>
      logger.warn("webhook_event_cleanup_failed", {
        message: error?.message || "failed",
        code: error?.code ?? null,
        status: error?.status ?? null,
      }),
    );
  }, 0);
  if (typeof kickoff.unref === "function") kickoff.unref();
  app.stopStartup = () => {
    clearTimeout(kickoff);
    stopCleanup();
    stopSettle();
  };
  return app;
}

// Ensures the app is open and its startup housekeeping has finished. Used by
// non-call routes (faxes, messages, patient messages) that need seeded data.
export async function ensureStarted() {
  return readyApp();
}
