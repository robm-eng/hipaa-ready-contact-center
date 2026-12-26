// instrumentation.js is compiled for Next's Edge runtime too. Node-only
// startup checks use node:crypto and must stay out of the Edge bundle, while
// still running in the Node runtime.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));
const source = readFileSync(`${root}instrumentation.js`, "utf8");
const require = createRequire(import.meta.url);
const { registerNode } = require("../instrumentation-node.mjs");

test("instrumentation.js has no static import of Node-only startup modules", () => {
  assert.doesNotMatch(source, /^\s*import\s+.*(?:operator-gate|copy-guard|node:crypto)/m);
  assert.match(source, /process\.env\.NEXT_RUNTIME\s*===\s*["']edge["']/);
  assert.match(source, /else\s*\{[\s\S]*instrumentation-node\.mjs/);
});

test("Node startup checks still refuse missing person-login secret", () => {
  assert.throws(
    () => registerNode({ CC_PERSON_LOGIN: "1" }),
    (error) => error.code === "SESSION_SECRET_MISSING",
  );
  assert.doesNotThrow(() =>
    registerNode({ CC_PERSON_LOGIN: "1", CC_SESSION_SECRET: "test-instrumentation-secret" }),
  );
});

test("Node startup checks still refuse an incomplete copy start", () => {
  assert.throws(
    () => registerNode({ COPY_OF_LIVE: "1" }),
    (error) => error.code === "COPY_RELAY_MISSING" && error.status === 503,
  );
});
