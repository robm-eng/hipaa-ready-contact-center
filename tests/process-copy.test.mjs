import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";

test("GET /api/health reports one stable process copy id with upSeconds and nothing else", async () => {
  const { GET } = await import("../app/api/health/route.js");
  const first = await (await GET()).json();
  const second = await (await GET()).json();
  assert.deepEqual(Object.keys(first).sort(), ["copy", "ok", "service", "upSeconds"]);
  assert.equal(first.ok, true);
  assert.equal(first.service, "telnyx-voice-contact-center");
  assert.match(first.copy, /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
  assert.equal(second.copy, first.copy);
  assert.equal(typeof first.upSeconds, "number");
  assert.ok(Number.isInteger(first.upSeconds) && first.upSeconds >= 0);
  assert.equal(typeof second.upSeconds, "number");
});

test("process copy id is logged once at start and stays the same across imports", () => {
  const script = [
    "const lines = [];",
    "const original = console.log;",
    "console.log = (line) => lines.push(line);",
    "const a = await import('./lib/process-copy.mjs');",
    "const b = await import('./lib/process-copy.mjs');",
    "console.log = original;",
    "const parsed = lines.map((line) => JSON.parse(line));",
    "const starts = parsed.filter((entry) => entry.msg === 'process_started');",
    "process.stdout.write(JSON.stringify({",
    "  lines: lines.length,",
    "  msg: starts[0]?.msg,",
    "  copy: starts[0]?.copy,",
    "  same: a.processCopyId === b.processCopyId && starts[0]?.copy === a.processCopyId,",
    "  keys: Object.keys(starts[0] || {}).sort(),",
    "}));",
  ].join("\n");
  const result = spawnSync(process.execPath, ["--input-type=module", "-e", script], {
    cwd: process.cwd(),
    encoding: "utf8",
  });
  assert.equal(result.status, 0, result.stderr);
  const out = JSON.parse(result.stdout);
  assert.equal(out.msg, "process_started");
  assert.equal(out.lines, 1);
  assert.equal(out.same, true);
  assert.deepEqual(out.keys, ["copy", "level", "msg", "ts"]);
  assert.match(out.copy, /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
});
