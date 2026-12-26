function stableStringify(value) {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(",")}]`;
  const keys = Object.keys(value).sort();
  return `{${keys
    .map((key) => `${JSON.stringify(key)}:${stableStringify(value[key])}`)
    .join(",")}}`;
}

function normalizedLegs(legs) {
  return [...(legs ?? [])]
    .map((leg) => JSON.parse(JSON.stringify(leg)))
    .sort((a, b) => String(a.id ?? "").localeCompare(String(b.id ?? "")));
}

function matchesReadBack(expected, actual) {
  if (!actual) return false;
  if (Number(actual.finishedAt) !== Number(expected.finishedAt)) return false;
  if (expected.kind === "audit" || actual.kind === "audit") {
    if (expected.kind !== "audit" || actual.kind !== "audit") return false;
    return stableStringify(actual.audit) === stableStringify(expected.audit);
  }
  if (expected.kind === "shift" || actual.kind === "shift") {
    if (expected.kind !== "shift" || actual.kind !== "shift") return false;
    return stableStringify(actual.shift) === stableStringify(expected.shift);
  }
  if (stableStringify(actual.call) !== stableStringify(expected.call)) return false;
  return (
    stableStringify(normalizedLegs(actual.legs)) ===
    stableStringify(normalizedLegs(expected.legs))
  );
}

function sortPending(entries) {
  return entries.sort(
    (a, b) =>
      Number(a.finishedAt ?? 0) - Number(b.finishedAt ?? 0) ||
      String(a.id).localeCompare(String(b.id)),
  );
}

function safeLog(logger, code, extra = {}) {
  try {
    logger?.warn?.(code, extra);
  } catch {
    // A logger can never break history draining.
  }
}

export const HISTORY_RETRY_FIRST_MS = 1000;
export const HISTORY_RETRY_MAX_MS = 300000;

function errorFields(error) {
  const status = Number(error?.status);
  const message = String(error?.message ?? "failed");
  return {
    code: error?.code ?? null,
    status: Number.isFinite(status) ? status : 0,
    message: message.length > 160 ? message.slice(-160) : message,
  };
}

// Drains pending history:<callId> rows from the Center into history tables.
// Writes happen at least once keyed by call id, then are read back, and only
// verified rows are removed from the Center. Failures leave the pending row
// and are retried later; a slow or failing writer never blocks a call turn.
export function createHistoryWriter({
  center,
  store,
  logger = console,
  batchSize = 25,
  clock = Date.now,
  initiallyPending = true,
} = {}) {
  if (!center || typeof center.ask !== "function" || typeof center.submit !== "function") {
    throw new TypeError("createHistoryWriter needs a center with ask and submit");
  }
  if (!store || typeof store.write !== "function" || typeof store.read !== "function") {
    throw new TypeError("createHistoryWriter needs a store with write and read");
  }
  if (!Number.isInteger(batchSize) || batchSize <= 0) {
    throw new TypeError("batchSize must be a positive integer");
  }

  let active = null;
  // Conservative synchronous view for sender sleep hooks. It starts true so
  // the first wake always checks; after each drain it reflects the leftover
  // pending rows without needing another ask.
  let pendingCache = initiallyPending !== false;
  // Failed drains back off from 1 s up to 5 min and start over on success.
  let retryFailures = 0;
  let retryAt = null;

  function scheduleRetry(now) {
    retryFailures += 1;
    const waitMs = Math.min(
      HISTORY_RETRY_MAX_MS,
      HISTORY_RETRY_FIRST_MS * 2 ** Math.min(retryFailures - 1, 30),
    );
    retryAt = now + waitMs;
  }

  function resetRetry() {
    retryFailures = 0;
    retryAt = null;
  }

  async function drainBatch(batch) {
    const ids = batch.map((entry) => entry.id);
    try {
      await store.write(batch);
    } catch (error) {
      safeLog(logger, "history_write_failed", {
        ...errorFields(error),
        count: batch.length,
      });
      return { written: 0, removed: 0, failed: batch.length };
    }
    let readBack;
    try {
      readBack = await store.read(ids);
    } catch (error) {
      safeLog(logger, "history_readback_failed", {
        ...errorFields(error),
        count: batch.length,
      });
      return { written: 0, removed: 0, failed: batch.length };
    }
    const byId = new Map((readBack ?? []).map((entry) => [String(entry.id), entry]));
    const verified = [];
    let failed = 0;
    for (const entry of batch) {
      if (matchesReadBack(entry, byId.get(entry.id))) verified.push(entry);
      else failed += 1;
    }
    if (verified.length === 0) {
      if (failed > 0) {
        safeLog(logger, "history_readback_mismatch", { count: failed });
      }
      return { written: 0, removed: 0, failed };
    }
    let removed = 0;
    try {
      const submitted = await center.submit({
        type: "history.written",
        internal: true,
        written: verified.map((entry) => ({
          id: entry.id,
          finishedAt: Number(entry.finishedAt),
        })),
      });
      removed = Number(submitted?.result?.removed ?? 0);
    } catch (error) {
      safeLog(logger, "history_remove_failed", {
        ...errorFields(error),
        count: verified.length,
      });
    }
    return { written: verified.length, removed, failed };
  }

  async function drain(now) {
    let written = 0;
    let removed = 0;
    let failed = 0;
    let first;
    try {
      first = await center.ask("pendingHistory", { page: true, limit: batchSize });
    } catch (error) {
      pendingCache = true;
      safeLog(logger, "history_pending_read_failed", errorFields(error));
      scheduleRetry(now);
      return { written: 0, removed: 0, failed: 0 };
    }
    if (Array.isArray(first)) {
      // Centers that answer the old full list shape (local app and test fakes).
      const pending = sortPending(first);
      pendingCache = pending.length > 0;
      for (let index = 0; index < pending.length; index += batchSize) {
        const batch = pending.slice(index, index + batchSize);
        const result = await drainBatch(batch);
        written += result.written;
        removed += result.removed;
        failed += result.failed;
        if (result.failed > 0) break;
      }
      if (pending.length > 0) pendingCache = removed < pending.length;
      if (failed > 0 || pendingCache) scheduleRetry(now);
      else resetRetry();
      return { written, removed, failed };
    }

    // Paged Center answers stay under the actor answer budget. Buffer rows
    // into the same SQL-sized batches so a large backlog writes as before.
    let page = first;
    let buffer = [];
    let total = 0;
    let done = false;
    let readFailed = false;
    const flush = async () => {
      if (buffer.length === 0 || failed > 0) return;
      const batch = buffer.splice(0, batchSize);
      const result = await drainBatch(batch);
      written += result.written;
      removed += result.removed;
      failed += result.failed;
    };
    while (page && typeof page === "object" && !Array.isArray(page)) {
      const entries = Array.isArray(page.entries) ? page.entries : [];
      total += entries.length;
      buffer.push(...entries);
      while (buffer.length >= batchSize && failed === 0) await flush();
      if (failed > 0) break;
      if (!page.next) {
        done = true;
        break;
      }
      if (entries.length === 0) {
        readFailed = true;
        break;
      }
      try {
        page = await center.ask("pendingHistory", {
          page: true,
          limit: batchSize,
          afterFinishedAt: Number(page.next.finishedAt) || 0,
          afterId: String(page.next.id ?? ""),
        });
      } catch (error) {
        readFailed = true;
        safeLog(logger, "history_pending_read_failed", errorFields(error));
        break;
      }
    }
    if (failed === 0 && !readFailed) {
      while (buffer.length > 0 && failed === 0) await flush();
    }
    if (failed > 0 || readFailed || !done) {
      pendingCache = true;
    } else {
      pendingCache = total > 0 && removed < total;
    }
    if (failed > 0 || pendingCache || !done) scheduleRetry(now);
    else resetRetry();
    return { written, removed, failed };
  }

  function runOnce(nowArg = null) {
    if (active) return active;
    const now = Number.isFinite(Number(nowArg)) ? Number(nowArg) : Number(clock());
    const run = Promise.resolve()
      .then(() => drain(now))
      .catch((error) => {
        safeLog(logger, "history_drain_failed", errorFields(error));
        scheduleRetry(now);
        return { written: 0, removed: 0, failed: 0 };
      });
    active = run;
    run.finally(() => {
      if (active === run) active = null;
    });
    return run;
  }

  return {
    runOnce,
    due(nowArg = null) {
      const now = Number.isFinite(Number(nowArg)) ? Number(nowArg) : Number(clock());
      if (retryAt !== null && now < retryAt) {
        return Promise.resolve({ written: 0, removed: 0, failed: 0 });
      }
      return runOnce(now);
    },
    nextAt() {
      if (!pendingCache || retryAt === null) return null;
      return retryAt;
    },
    hasPending() {
      return pendingCache;
    },
    async pendingCount() {
      const answer = await center.ask("pendingHistory", { count: true });
      const count = Array.isArray(answer) ? answer.length : Number(answer?.count ?? 0);
      pendingCache = count > 0;
      return count;
    },
  };
}
