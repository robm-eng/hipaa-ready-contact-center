import test from "node:test";
import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const DIRS = ["lib", "app", "components"];
const EXTENSIONS = new Set([".js", ".mjs", ".jsx"]);

// Only places where the role id string is not an access decision, or where a
// parallel branch owns the screen:
const ALLOW = [
  ["lib/roles.mjs", () => true, "admin role id is locked by definition in the pure rules"],
  ["lib/access.mjs", (line) => line.includes('=== "admin"'), "last-admin count and guard stay on role id admin"],
  ["lib/center/questions.mjs", (line) => line.includes('=== "admin"'), "hasActiveAdmin checks role id admin"],
  ["lib/auth.mjs", (line) => line.includes('role === "agent"'), "legacy sign-in-off user store keeps its old behavior"],
  ["lib/center/calls.mjs", () => true, "call leg/call part role from Telnyx payload"],
  ["lib/center/webhooks.mjs", () => true, "relay clientState and leg role"],
  ["lib/center/transfers.mjs", (line) => line.includes("event.role"), "transfer event leg role"],
  ["lib/center/telnyx-commands.mjs", (line) => line.includes("command.role"), "dial command leg role"],
  ["lib/center/demo.mjs", (line) => line.includes("command.role"), "demo dial command leg role"],
];

async function filesIn(dir) {
  const out = [];
  let entries = [];
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const entry of entries) {
    if (entry.name === "node_modules" || entry.name.startsWith(".")) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...(await filesIn(full)));
    else if (EXTENSIONS.has(path.extname(entry.name))) out.push(full);
  }
  return out;
}

const PATTERN = /\brole\s*(?:===|!==|==|!=)\s*["'](agent|supervisor|admin)["']|["'](agent|supervisor|admin)["']\s*(?:===|!==)\s*[A-Za-z0-9_?.]+role\b/g;

test("no access decision is made from a hard-coded human role name", async () => {
  const hits = [];
  for (const dir of DIRS) {
    for (const file of await filesIn(path.join(ROOT, dir))) {
      const relative = path.relative(ROOT, file).split(path.sep).join("/");
      const source = await readFile(file, "utf8");
      const lines = source.split("\n");
      for (let index = 0; index < lines.length; index += 1) {
        const line = lines[index];
        PATTERN.lastIndex = 0;
        if (!PATTERN.test(line)) continue;
        const allowed = ALLOW.find(([allowFile, check]) => allowFile === relative && check(line));
        if (!allowed) hits.push(`${relative}:${index + 1}: ${line.trim()}`);
      }
    }
  }
  assert.deepEqual(hits, []);
});
