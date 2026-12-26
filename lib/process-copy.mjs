import { randomUUID } from "node:crypto";
import { logger } from "./logger.mjs";

// Random id for this running copy of the app, made once at module load and
// used only by GET /api/health and the one process start log line.
const startedAt = Date.now();
export const processCopyId = randomUUID();

logger.info("process_started", { copy: processCopyId });

export function processUpSeconds(now = Date.now()) {
  return Math.max(0, Math.floor((now - startedAt) / 1000));
}
