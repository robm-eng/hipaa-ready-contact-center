import test from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

function sourceFiles(dir) {
  const out = [];
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) {
      if (name === "node_modules" || name === ".next" || name === "build") continue;
      out.push(...sourceFiles(full));
    } else if (/\.(?:js|mjs)$/.test(name)) {
      out.push(full);
    }
  }
  return out;
}

function isCenterPath(rel) {
  return rel === "lib/center" || rel.startsWith(`lib/center${sep}`);
}

function relPath(file) {
  return relative(ROOT, file);
}

const ALLOWED_CENTER_IMPORTS = new Map([
  ["lib/center/app.mjs", null],
  ["lib/center/staff-state.mjs", null],
  ["lib/center/test-support.mjs", null],
  ["lib/center/webhooks.mjs", new Set(["handleVoiceWebhook", "handleSoftphoneRelayEvent"])],
]);

const FORBIDDEN = [
  ["Center internals via .center", /\.center\b/],
  ["raw Center read()", /\b(?:app|current|center)\.read\s*\(/],
  [
    "direct Center record helper",
    /\b(?:callRecord|agentRecord|callbackRecord|stateForViewer|finishedStateForViewer|snapshotWithHistory|findCallWithLegs|engineForReads|listDrafts)\s*\(/,
  ],
  [
    "full app property outside the facade",
    /\bapp\.(?:store|client|historyStore|historyWriter|sender|ticker|version|ready)\b/,
  ],
];

function importSpecifiers(source) {
  const found = [];
  const staticImport = /import\s+(?:([^"']+?)\s+from\s+)?["']([^"']+)["']/g;
  let match;
  while ((match = staticImport.exec(source))) {
    found.push({ names: match[1] ?? "", spec: match[2] });
  }
  const dynamicImport = /import\s*\(\s*["']([^"']+)["']\s*\)/g;
  while ((match = dynamicImport.exec(source))) {
    found.push({ names: "", spec: match[1] });
  }
  return found;
}

function namedImports(clause) {
  const brace = /\{([^}]*)\}/.exec(clause);
  if (!brace) return [];
  return brace[1]
    .split(",")
    .map((part) => part.trim().split(/\s+as\s+/)[0].trim())
    .filter(Boolean);
}

test("site reaches the Center only through submit, ask and subscribe", () => {
  const violations = [];
  const files = ["app", "lib"].flatMap((dir) => sourceFiles(join(ROOT, dir)));
  for (const file of files) {
    const rel = relPath(file);
    if (isCenterPath(rel)) continue;
    const source = readFileSync(file, "utf8");
    for (const [label, pattern] of FORBIDDEN) {
      const lines = source.split("\n");
      for (let index = 0; index < lines.length; index += 1) {
        if (pattern.test(lines[index])) {
          violations.push(`${rel}:${index + 1} ${label}: ${lines[index].trim()}`);
        }
      }
    }
    for (const { names, spec } of importSpecifiers(source)) {
      if (!spec.startsWith(".")) continue;
      const target = relPath(resolve(dirname(file), spec));
      const normalized = target.split(sep).join("/");
      if (!normalized.startsWith("lib/center/")) continue;
      if (!ALLOWED_CENTER_IMPORTS.has(normalized)) {
        violations.push(`${rel} imports private Center module ${normalized}`);
        continue;
      }
      const allowedNames = ALLOWED_CENTER_IMPORTS.get(normalized);
      if (allowedNames) {
        for (const name of namedImports(names)) {
          if (!allowedNames.has(name)) {
            violations.push(`${rel} imports private Center export ${normalized}#${name}`);
          }
        }
      }
    }
  }
  assert.deepEqual(violations, [], `Center bridge violations:\n${violations.join("\n")}`);
});
