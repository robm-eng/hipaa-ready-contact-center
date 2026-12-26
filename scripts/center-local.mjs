// Runs the hosted Center function locally with a small stand-in actor runtime
// (file-backed storage and alarms). No Telnyx account changes, no live calls.
//   node scripts/center-local.mjs [--file .data/center-local.json] [--port 3198] [--db <sqlite>]
import path from "node:path";
import { fileURLToPath } from "node:url";
import { listenLocalCenter } from "../lib/center/edge/local.mjs";
import { transferRecordPlans } from "../lib/center/edge/transfer-records.mjs";
import { executeSavedCommand } from "../lib/center/execute.mjs";
import { createTelnyxClient } from "../lib/telnyx-client.mjs";
import { createSqliteBinding } from "./changeover-db.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (!arg.startsWith("--")) throw new Error(`Unexpected argument: ${arg}`);
    out[arg.slice(2)] = argv[++i];
  }
  return out;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const file = path.resolve(args.file ?? path.join(ROOT, ".data", "center-local.json"));
  const port = Number(args.port ?? 3198);
  const secret = process.env.CENTER_SECRET || args.secret;
  if (!String(secret ?? "").trim()) {
    throw new Error("CENTER_SECRET or --secret is required; no public default secret is used.");
  }
  const db = args.db ? createSqliteBinding(path.resolve(args.db)) : null;
  const local = await listenLocalCenter({
    file,
    port,
    secret,
    plans: transferRecordPlans(),
    autoAlarm: true,
    autoSender: true,
    db,
    execute: async (row) => {
      const deps = await local.core.ask("sendDeps", { callId: row.callId });
      const client = deps?.liveReady ? createTelnyxClient() : null;
      return executeSavedCommand(row, {
        client,
        call: deps?.call ?? null,
        legs: deps?.legs ?? [],
        settings: deps?.settings ?? {},
        liveReady: Boolean(deps?.liveReady),
        knownNumbers: deps?.knownNumbers ?? [],
      });
    },
  });
  console.log(`center-local listening on ${local.url} storage=${file}`);
  const stop = async () => {
    await local.stop();
    if (db) await db.close();
    process.exit(0);
  };
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((error) => {
    console.error(error.message);
    process.exit(1);
  });
}
