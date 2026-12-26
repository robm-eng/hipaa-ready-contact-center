// Node-only startup checks. Loaded by instrumentation.js only in the Node
// runtime; these modules use node:crypto and must stay out of Edge bundles.
import { assertStartupSecrets } from "./lib/operator-gate.mjs";
import { assertCopyStart } from "./lib/copy-guard.mjs";

export function registerNode(env = process.env) {
  assertStartupSecrets(env);
  assertCopyStart({ env });
}
