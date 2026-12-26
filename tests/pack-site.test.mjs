import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const PACK_SCRIPT = path.join(REPO_ROOT, "golive", "pack-site.sh");

function git(root, args) {
  const result = spawnSync("git", ["-C", root, ...args], { encoding: "utf8" });
  if (result.status !== 0) throw new Error(result.stderr || result.stdout);
  return result;
}

function installFakeNpm(t) {
  const bin = mkdtempSync(path.join(os.tmpdir(), "packsite-fake-bin-"));
  t.after(() => rmSync(bin, { recursive: true, force: true }));
  const npm = path.join(bin, "npm");
  writeFileSync(npm, `#!/bin/sh
if [ "$1" = "run" ] && [ "$2" = "build" ]; then
  mkdir -p build/standalone/vendor/pkg
  printf '// standalone\\n' > build/standalone/server.js
  printf 'module.exports = {};\\n' > build/standalone/vendor/pkg/index.js
  exit 0
fi
exit 2
`);
  chmodSync(npm, 0o755);
  const previousPath = process.env.PATH;
  process.env.PATH = `${bin}${path.delimiter}${previousPath}`;
  t.after(() => {
    process.env.PATH = previousPath;
  });
}

function makeFixture(t, { funcId = "00000000-0000-4000-8000-000000000001" } = {}) {
  const root = mkdtempSync(path.join(os.tmpdir(), "packsite-repo-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const write = (rel, text) => {
    const file = path.join(root, rel);
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, text);
    return file;
  };
  write(".gitignore", "node_modules/\n.env\n.env.*\n!.env.example\n");
  write(".env.example", "TELNYX_API_KEY=\n");
  write("func.toml", `[edge_compute]\nfunc_id = "${funcId}"\nfunc_name = "contact-center"\n`);
  write("server.mjs", "// server\n");
  write("package.json", '{"scripts":{"build":"next build"}}\n');
  write("relay/src/index.ts", "export default {};\n");
  write("relay/package.json", '{"name":"relay"}\n');
  for (const removed of [
    "tests/a.test.mjs",
    "tools/x.sh",
    "test-caller/run.mjs",
    "relay/tests/r.test.mjs",
    "relay/scripts/s.sh",
    "relay/telnyx.toml",
    "golive/copy/prepare.mjs",
    "docs/guide.md",
    ".build/PROGRESS.md",
    ".build/state.txt",
    ".opencode/agent.md",
    "build/old.txt",
    "README.md",
    "AGENTS.md",
  ]) {
    write(removed, "remove me\n");
  }
  mkdirSync(path.join(root, "node_modules", "pkg"), { recursive: true });
  write("node_modules/pkg/index.js", "module.exports = {};\n");
  write(".env", "TELNYX_API_KEY=never\n");
  git(root, ["init", "-q"]);
  git(root, ["add", "-A"]);
  git(root, ["-c", "user.name=test", "-c", "user.email=test@example.invalid", "commit", "-q", "-m", "fixture"]);
  return root;
}

function runPack(root, dest, { expectFuncId, copy = false } = {}) {
  const env = {
    ...process.env,
    PACK_REPO: root,
  };
  if (expectFuncId) env.PACK_EXPECT_FUNC_ID = expectFuncId;
  if (copy) env.PACK_COPY = "1";
  else delete env.PACK_COPY;
  return spawnSync("bash", [PACK_SCRIPT, "HEAD", dest], {
    cwd: root,
    env,
    encoding: "utf8",
    timeout: 30000,
  });
}

function listEntries(dir, prefix = "") {
  const entries = [];
  for (const entry of readdirSync(path.join(dir, prefix), { withFileTypes: true })) {
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) entries.push(...listEntries(dir, rel));
    else entries.push(rel);
  }
  return entries.sort();
}

test("pack-site.sh keeps relay/src and leaves out the removed parts, node_modules and .env", (t) => {
  installFakeNpm(t);
  const root = makeFixture(t);
  const dest = path.join(root, "..", `packsite-out-${process.pid}-${Date.now()}`);
  t.after(() => rmSync(dest, { recursive: true, force: true }));
  const result = runPack(root, dest);
  assert.equal(result.status, 0, result.stderr || result.stdout);

  const files = listEntries(dest);
  assert.ok(files.includes("relay/src/index.ts"), "relay/src must stay: the build imports it");
  assert.ok(files.includes("server.mjs"));
  assert.ok(files.includes("func.toml"));
  assert.ok(files.includes("build/standalone/server.js"));
  assert.ok(files.includes("build/standalone/vendor/pkg/index.js"));
  assert.ok(files.includes(".env.example"));

  for (const removed of [
    "tests/a.test.mjs",
    "tools/x.sh",
    "test-caller/run.mjs",
    "relay/tests/r.test.mjs",
    "relay/scripts/s.sh",
    "relay/telnyx.toml",
    "golive/copy/prepare.mjs",
    "docs/guide.md",
    ".build/PROGRESS.md",
    ".build/state.txt",
    ".opencode/agent.md",
    "build/old.txt",
    "README.md",
    "AGENTS.md",
  ]) {
    assert.equal(files.includes(removed), false, `packed site must not include ${removed}`);
  }
  for (const rel of files) {
    assert.equal(rel.startsWith("tests/"), false, rel);
    assert.equal(rel.startsWith("tools/"), false, rel);
    assert.equal(rel.startsWith("test-caller/"), false, rel);
    assert.equal(rel.startsWith("relay/tests/"), false, rel);
    assert.equal(rel.startsWith("relay/scripts/"), false, rel);
    assert.equal(rel.startsWith("golive/"), false, rel);
    assert.equal(rel.startsWith("docs/"), false, rel);
    assert.equal(rel.startsWith(".build/"), false, rel);
    assert.equal(rel.startsWith(".opencode/"), false, rel);
    assert.equal(rel.startsWith("node_modules/"), false, rel);
    assert.equal(rel.endsWith(".md"), false, rel);
    const base = path.basename(rel);
    assert.ok(
      !(base === ".env" || (base.startsWith(".env.") && base !== ".env.example")),
      `packed site must not include ${rel}`,
    );
  }
  assert.equal(lstatSync(path.join(dest, "node_modules"), { throwIfNoEntry: false }) === undefined, true);
  assert.equal(existsSync(path.join(dest, "build", "standalone", "vendor")), true);
  assert.match(readFileSync(path.join(dest, "func.toml"), "utf8"), /func_id = "00000000-0000-4000-8000-000000000001"/);
});

test("pack-site.sh refuses an existing DIR, a dirty tree, a wrong func_id, and .env inside the commit", (t) => {
  installFakeNpm(t);

  {
    const root = makeFixture(t);
    const dest = path.join(root, "..", `packsite-existing-${process.pid}-${Date.now()}`);
    mkdirSync(dest);
    writeFileSync(path.join(dest, "keep.txt"), "keep");
    t.after(() => rmSync(dest, { recursive: true, force: true }));
    const result = runPack(root, dest);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /already exists/);
    assert.equal(readFileSync(path.join(dest, "keep.txt"), "utf8"), "keep");
  }

  {
    const root = makeFixture(t);
    const dest = path.join(root, "..", `packsite-dirty-${process.pid}-${Date.now()}`);
    t.after(() => rmSync(dest, { recursive: true, force: true }));
    writeFileSync(path.join(root, "server.mjs"), "// changed\n");
    const result = runPack(root, dest);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /dirty/);
    assert.equal(existsSync(dest), false);
  }

  {
    const root = makeFixture(t, { funcId: "00000000-0000-4000-8000-000000000011" });
    const dest = path.join(root, "..", `packsite-wrongid-${process.pid}-${Date.now()}`);
    t.after(() => rmSync(dest, { recursive: true, force: true }));
    const result = runPack(root, dest);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /func_id/);
    assert.equal(existsSync(dest), false);
  }

  {
    const root = makeFixture(t);
    const dest = path.join(root, "..", `packsite-env-${process.pid}-${Date.now()}`);
    t.after(() => rmSync(dest, { recursive: true, force: true }));
    git(root, ["add", "-f", ".env"]);
    git(root, ["-c", "user.name=test", "-c", "user.email=test@example.invalid", "commit", "-q", "-m", "env"]);
    const result = runPack(root, dest);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /env/);
    assert.equal(existsSync(dest), false);
  }
});

test("golive/copy/voice-app.json is git-ignored so setup-copy's file does not dirty the tree", () => {
  const result = spawnSync(
    "git",
    ["-C", REPO_ROOT, "check-ignore", "--no-index", "-q", "golive/copy/voice-app.json"],
    { encoding: "utf8" },
  );
  assert.equal(result.status, 0, "golive/copy/voice-app.json must be ignored");
});

test("live pack refuses an untracked file outside golive/ but allows one inside golive/", (t) => {
  installFakeNpm(t);

  {
    const root = makeFixture(t);
    const dest = path.join(root, "..", `packsite-untracked-outside-${process.pid}-${Date.now()}`);
    t.after(() => rmSync(dest, { recursive: true, force: true }));
    writeFileSync(path.join(root, "stray.txt"), "not committed\n");
    const result = runPack(root, dest);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /untracked/i);
    assert.equal(existsSync(dest), false);
  }

  {
    const root = makeFixture(t);
    const dest = path.join(root, "..", `packsite-untracked-inside-${process.pid}-${Date.now()}`);
    t.after(() => rmSync(dest, { recursive: true, force: true }));
    writeFileSync(path.join(root, "golive", "notes.txt"), "local note\n");
    const result = runPack(root, dest);
    assert.equal(result.status, 0, result.stderr || result.stdout);
    assert.equal(existsSync(path.join(dest, "server.mjs")), true);
  }
});

test("copy pack ignores untracked files but still refuses tracked changes", (t) => {
  installFakeNpm(t);

  {
    const root = makeFixture(t);
    const dest = path.join(root, "..", `packsite-copy-untracked-${process.pid}-${Date.now()}`);
    t.after(() => rmSync(dest, { recursive: true, force: true }));
    writeFileSync(path.join(root, "stray.txt"), "not committed\n");
    writeFileSync(path.join(root, "golive", "notes.txt"), "local note\n");
    const result = runPack(root, dest, { copy: true });
    assert.equal(result.status, 0, result.stderr || result.stdout);
    assert.equal(existsSync(path.join(dest, "server.mjs")), true);
  }

  {
    const root = makeFixture(t);
    const dest = path.join(root, "..", `packsite-copy-dirty-${process.pid}-${Date.now()}`);
    t.after(() => rmSync(dest, { recursive: true, force: true }));
    writeFileSync(path.join(root, "server.mjs"), "// changed\n");
    const result = runPack(root, dest, { copy: true });
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /dirty|changed/i);
    assert.equal(existsSync(dest), false);
  }
});
