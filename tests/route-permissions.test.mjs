import test from "node:test";
import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { PERMISSIONS } from "../lib/access.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const API_DIR = path.join(ROOT, "app", "api");
const MUTATING = new Set(["POST", "PUT", "PATCH", "DELETE"]);

// Mutating handlers that intentionally do not call requireAction/requireAnyAction.
// Each entry must still have a mutating export so stale exceptions fail loudly.
const ALLOWED_WITHOUT_ACTION = new Map([
  ["app/api/auth/login/route.js", "sign-in endpoint verifies credentials before a session exists"],
  ["app/api/auth/logout/route.js", "sign-out endpoint revokes the caller's own session and clears the cookie"],
  ["app/api/auth/first-admin/route.js", "first-admin bootstrap checks the shared password before any admin exists"],
  ["app/api/auth/sign-in/route.js", "person sign-in verifies credentials before a session exists"],
  ["app/api/auth/sign-out/route.js", "person sign-out revokes the caller's own session and clears the cookie"],
  ["app/api/auth/unlock/route.js", "unlock verifies the locked person's own password"],
  ["app/api/auth/change-password/route.js", "signed-in person changes their own password through session-only auth:change_password"],
  ["app/api/softphone/relay-events/route.js", "relay ingest authenticated by the signed relay headers inside the runtime"],
  ["app/api/telnyx/voice/webhook/route.js", "signed Telnyx webhook, not a logged-in user action"],
  ["app/api/telnyx/fax/webhook/route.js", "signed Telnyx webhook, not a logged-in user action"],
  ["app/api/telnyx/messaging/webhook/route.js", "signed Telnyx webhook, not a logged-in user action"],
  ["app/api/recordings/[id]/playback/route.js", "POST is a 405 Method Not Allowed stub; GET checks recording:listen"],
]);

async function routeFiles(dir) {
  const entries = await readdir(dir, { withFileTypes: true });
  const files = [];
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) files.push(...(await routeFiles(full)));
    else if (entry.isFile() && entry.name === "route.js") files.push(full);
  }
  return files;
}

function relative(file) {
  return path.relative(ROOT, file).split(path.sep).join("/");
}

function exportedHandlers(source) {
  const blocks = [];
  const exportLine = /^export\s+/gm;
  const starts = [];
  let match;
  while ((match = exportLine.exec(source))) starts.push(match.index);
  for (let i = 0; i < starts.length; i += 1) {
    const block = source.slice(starts[i], starts[i + 1] ?? source.length);
    const header = block.match(/^export\s+(?:async\s+)?(?:function|const)\s+(GET|POST|PUT|PATCH|DELETE)\b/);
    if (!header) continue;
    // `export const dynamic = ...` and other constants do not match GET/POST/etc.
    blocks.push({ method: header[1], source: block });
  }
  return blocks;
}

function handlerHasCheck(handler, byMethod, seen = new Set()) {
  if (/\brequire(?:Action|AnyAction)\s*\(/.test(handler.source)) return true;
  if (/\bpressRoute\s*\(/.test(handler.source)) return true;
  if (seen.has(handler.method)) return false;
  seen.add(handler.method);
  const alias = handler.source.match(
    /^export\s+const\s+(?:GET|POST|PUT|PATCH|DELETE)\s*=\s*(GET|POST|PUT|PATCH|DELETE)\s*;?/,
  );
  if (alias && byMethod.has(alias[1])) {
    return handlerHasCheck(byMethod.get(alias[1]), byMethod, seen);
  }
  return false;
}

function pressPermissions(source) {
  const names = [];
  const literal = /\bpermission\s*:\s*(["'])([^"']+)\1/g;
  let match;
  while ((match = literal.exec(source))) names.push(match[2]);
  return names;
}

function permissionCalls(source) {
  const names = [];
  const actionLiteral = /requireAction\s*\(\s*[^,]+,\s*(["'])([^"']+)\1\s*\)/g;
  const anyLiteral = /requireAnyAction\s*\(\s*[^,]+,\s*\[([^\]]*)\]\s*\)/g;
  let match;
  while ((match = actionLiteral.exec(source))) names.push(match[2]);
  while ((match = anyLiteral.exec(source))) {
    const inner = match[1];
    for (const item of inner.matchAll(/(["'])([^"']+)\1/g)) names.push(item[2]);
  }
  const callCount = (source.match(/\brequire(?:Action|AnyAction)\s*\(/g) ?? []).length;
  const matchedCount =
    (source.match(actionLiteral) ?? []).length + (source.match(anyLiteral) ?? []).length;
  return { names, callCount, matchedCount };
}

test("every mutating API route handler checks a known permission unless allowlisted", async () => {
  const files = (await routeFiles(API_DIR)).sort();
  assert.ok(files.length >= 40, `expected to walk API routes, found ${files.length}`);

  const seenAllowlist = new Set();
  const problems = [];
  let checkedMutatingHandlers = 0;

  for (const file of files) {
    const rel = relative(file);
    const source = await readFile(file, "utf8");
    const handlers = exportedHandlers(source);
    const mutating = handlers.filter((handler) => MUTATING.has(handler.method));

    const { names, callCount, matchedCount } = permissionCalls(source);
    if (callCount !== matchedCount) {
      problems.push(`${rel}: has a permission check whose arguments are not literal permission name(s)`);
    }
    if (/\bpressRoute\s*\(/.test(source)) {
      const pressed = pressPermissions(source);
      if (pressed.length === 0) {
        problems.push(`${rel}: pressRoute call has no literal permission name`);
      }
      for (const name of pressed) names.push(name);
    }
    for (const name of names) {
      if (!Object.hasOwn(PERMISSIONS, name)) {
        problems.push(`${rel}: unknown permission "${name}"`);
      }
    }

    if (mutating.length === 0) continue;
    if (ALLOWED_WITHOUT_ACTION.has(rel)) {
      seenAllowlist.add(rel);
      continue;
    }

    const byMethod = new Map(handlers.map((handler) => [handler.method, handler]));
    for (const handler of mutating) {
      checkedMutatingHandlers += 1;
      if (!handlerHasCheck(handler, byMethod)) {
        problems.push(`${rel}: ${handler.method} handler has no requireAction/requireAnyAction check`);
      }
    }
  }

  for (const rel of ALLOWED_WITHOUT_ACTION.keys()) {
    if (!seenAllowlist.has(rel)) {
      problems.push(`allowlist entry ${rel} is not a mutating route file`);
    }
  }

  assert.equal(problems.length, 0, problems.join("\n"));
  assert.ok(checkedMutatingHandlers >= 25, `expected at least 25 checked mutating handlers, saw ${checkedMutatingHandlers}`);
});

test("route permission literals are all in the section 1 permission table", async () => {
  const files = (await routeFiles(API_DIR)).sort();
  const found = new Set();
  const unknown = [];
  for (const file of files) {
    const source = await readFile(file, "utf8");
    const { names } = permissionCalls(source);
    if (/\bpressRoute\s*\(/.test(source)) names.push(...pressPermissions(source));
    for (const name of names) {
      found.add(name);
      if (!Object.hasOwn(PERMISSIONS, name)) unknown.push(`${relative(file)}: ${name}`);
    }
  }
  assert.deepEqual(unknown, []);
  assert.ok(found.has("recording:manage"));
  assert.ok(found.has("users:manage"));
  assert.ok(found.has("call:listen"));
  assert.ok(found.has("routing:write"));
  assert.ok(found.has("lines:manage"));
  assert.ok(found.has("callbacks:work"));
  assert.ok(found.has("texting:send"));
});
