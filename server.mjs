import { existsSync } from "node:fs";
import Module from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { logger } from "./lib/logger.mjs";
import { assertStartupSecrets } from "./lib/operator-gate.mjs";

try {
  assertStartupSecrets(process.env);
} catch (error) {
  logger.error("startup_refused", { reason: error.reason ?? null });
  console.error(error.message);
  process.exit(1);
}

const port = Number.parseInt(process.env.PORT || "3000", 10);
const hostname = process.env.HOST || "0.0.0.0";
const standaloneServer = fileURLToPath(new URL("./build/standalone/server.js", import.meta.url));

if (!existsSync(standaloneServer)) {
  logger.error("standalone_server_missing", { message: "Run npm run build before npm start." });
  process.exit(1);
}

// Standalone runtime dependencies live in vendor/ because the host excludes any
// folder named node_modules from the uploaded bundle.
const vendorDir = join(dirname(standaloneServer), "vendor");
if (existsSync(vendorDir)) {
  process.env.NODE_PATH = [vendorDir, process.env.NODE_PATH].filter(Boolean).join(":");
  Module._initPaths();
}

// Next's standalone server binds HOSTNAME directly; container runtimes often set
// it to the container id, so pass the host explicitly. PORT stays the host port.
process.env.PORT = String(port);
process.env.HOSTNAME = hostname;

await import(new URL("./build/standalone/server.js", import.meta.url).href);
