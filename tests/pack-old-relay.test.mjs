import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const PACK_SCRIPT = path.join(REPO_ROOT, "golive", "pack-old-relay.sh");

function git(root, args) {
  const result = spawnSync("git", ["-C", root, ...args], { encoding: "utf8" });
  if (result.status !== 0) throw new Error(result.stderr || result.stdout);
  return result.stdout.trim();
}

function write(root, rel, text) {
  const file = path.join(root, rel);
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, text);
}

function makeFixture(t) {
  const root = mkdtempSync(path.join(os.tmpdir(), "packoldrelay-repo-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  write(root, ".gitignore", "relay/node_modules/\n.env\n");
  write(root, "relay/telnyx.toml", [
    'name = "cc-audio-relay"',
    'main = "src/index.ts"',
    "",
    '[[actors]]',
    'binding = "ROOMS"',
    'type = "AudioRelay"',
    "",
    "[edge_compute]",
    'func_id = "00000000-0000-4000-8000-000000000002"',
    "",
  ].join("\n"));
  write(root, "relay/package.json", '{"name":"cc-audio-relay","type":"module","private":true}\n');
  write(root, "relay/package-lock.json", '{"lockfileVersion":3}\n');
  write(root, "relay/tsconfig.json", '{"compilerOptions":{}}\n');
  write(root, "relay/src/index.ts", 'import { StatefulActor } from "@telnyx/edge-runtime";\nexport default { StatefulActor };\n');
  write(root, "relay/src/sound.mjs", "export const sound = 1;\n");
  write(root, "relay/tests/old.test.mjs", "// not in the packed old relay\n");
  write(root, "relay/scripts/tool.mjs", "// not in the packed old relay\n");
  write(root, "lib/outside.mjs", "export const outside = 1;\n");
  write(root, "relay/node_modules/@telnyx/edge-runtime/package.json", '{"name":"@telnyx/edge-runtime","type":"module","main":"index.js"}\n');
  write(root, "relay/node_modules/@telnyx/edge-runtime/index.js", "export class StatefulActor {}\n");
  git(root, ["init", "-q"]);
  git(root, ["add", "-A"]);
  git(root, ["-c", "user.name=test", "-c", "user.email=test@example.invalid", "commit", "-q", "-m", "old sound program"]);
  return root;
}

function commitAll(root, message) {
  git(root, ["add", "-A"]);
  git(root, ["-c", "user.name=test", "-c", "user.email=test@example.invalid", "commit", "-q", "-m", message]);
  return git(root, ["rev-parse", "HEAD"]);
}

function runPack(root, commit, dest) {
  return spawnSync("bash", [PACK_SCRIPT, commit, dest], {
    cwd: root,
    env: { ...process.env, PACK_REPO: root },
    encoding: "utf8",
    timeout: 30000,
  });
}

test("pack-old-relay.sh packs the old sound relay only, links node_modules and runs the dry bundle check", (t) => {
  const root = makeFixture(t);
  const dest = path.join(os.tmpdir(), `packoldrelay-out-${process.pid}-${Date.now()}`);
  t.after(() => rmSync(dest, { recursive: true, force: true }));
  const short = git(root, ["rev-parse", "--short=12", "HEAD"]);
  const result = runPack(root, "HEAD", dest);
  assert.equal(result.status, 0, result.stderr || result.stdout);
  assert.deepEqual(result.stdout.trim().split("\n"), [short, path.join(dest, "relay")]);
  assert.equal(existsSync(path.join(dest, "relay/src/index.ts")), true);
  assert.equal(existsSync(path.join(dest, "relay/src/sound.mjs")), true);
  assert.equal(existsSync(path.join(dest, "relay/telnyx.toml")), true);
  assert.equal(existsSync(path.join(dest, "relay/package.json")), true);
  assert.equal(existsSync(path.join(dest, "relay/package-lock.json")), true);
  assert.equal(existsSync(path.join(dest, "relay/tsconfig.json")), true);
  assert.equal(existsSync(path.join(dest, "lib")), false);
  assert.equal(existsSync(path.join(dest, "relay/src/build-version.mjs")), false);
  assert.equal(existsSync(path.join(dest, "relay/tests/old.test.mjs")), false);
  assert.equal(existsSync(path.join(dest, "relay/scripts/tool.mjs")), false);
  const modules = path.join(dest, "relay/node_modules");
  assert.equal(lstatSync(modules).isSymbolicLink(), true);
  assert.equal(realpathSync(modules), realpathSync(path.join(root, "relay/node_modules")));
  assert.equal(readFileSync(path.join(dest, "relay/telnyx.toml"), "utf8").includes("00000000-0000-4000-8000-000000000002"), true);
});

test("pack-old-relay.sh refuses existing DIR, dirty tree, unknown commit, env file, wrong func_id, build-version and outside imports", (t) => {
  const root = makeFixture(t);
  const existing = path.join(os.tmpdir(), `packoldrelay-existing-${process.pid}-${Date.now()}`);
  mkdirSync(existing);
  t.after(() => rmSync(existing, { recursive: true, force: true }));
  const refused = runPack(root, "HEAD", existing);
  assert.notEqual(refused.status, 0);
  assert.match(refused.stderr, /already exists/);

  write(root, "relay/src/sound.mjs", "export const sound = 2;\n");
  const dirtyDest = path.join(os.tmpdir(), `packoldrelay-dirty-${process.pid}-${Date.now()}`);
  t.after(() => rmSync(dirtyDest, { recursive: true, force: true }));
  const dirty = runPack(root, "HEAD", dirtyDest);
  assert.notEqual(dirty.status, 0);
  assert.match(dirty.stderr, /dirty or has untracked files/);
  assert.equal(existsSync(dirtyDest), false);
  git(root, ["checkout", "--", "relay/src/sound.mjs"]);

  const unknownDest = path.join(os.tmpdir(), `packoldrelay-unknown-${process.pid}-${Date.now()}`);
  t.after(() => rmSync(unknownDest, { recursive: true, force: true }));
  const unknown = runPack(root, "not-a-commit", unknownDest);
  assert.notEqual(unknown.status, 0);
  assert.match(unknown.stderr, /unknown commit/);

  write(root, "relay/.env", "SECRET=not-real\n");
  git(root, ["add", "-f", "relay/.env"]);
  const envCommit = commitAll(root, "env file");
  git(root, ["rm", "--cached", "-q", "relay/.env"]);
  rmSync(path.join(root, "relay/.env"));
  commitAll(root, "remove env file");
  const envDest = path.join(os.tmpdir(), `packoldrelay-env-${process.pid}-${Date.now()}`);
  t.after(() => rmSync(envDest, { recursive: true, force: true }));
  const env = runPack(root, envCommit, envDest);
  assert.notEqual(env.status, 0);
  assert.match(env.stderr, /env file/);

  write(root, "relay/telnyx.toml", readFileSync(path.join(root, "relay/telnyx.toml"), "utf8").replace(/00000000-[0-9a-f-]+/, "11111111-2222-3333-4444-555555555555"));
  const funcCommit = commitAll(root, "wrong func id");
  write(root, "relay/telnyx.toml", readFileSync(path.join(root, "relay/telnyx.toml"), "utf8").replace(/11111111-[0-9a-f-]+/, "00000000-0000-4000-8000-000000000002"));
  commitAll(root, "restore func id");
  const funcDest = path.join(os.tmpdir(), `packoldrelay-func-${process.pid}-${Date.now()}`);
  t.after(() => rmSync(funcDest, { recursive: true, force: true }));
  const func = runPack(root, funcCommit, funcDest);
  assert.notEqual(func.status, 0);
  assert.match(func.stderr, /func_id 00000000-0000-4000-8000-000000000002/);

  write(root, "relay/src/build-version.mjs", 'export const RELAY_BUILD_VERSION = "dev";\n');
  const versionCommit = commitAll(root, "has build version");
  rmSync(path.join(root, "relay/src/build-version.mjs"));
  commitAll(root, "remove build version");
  const versionDest = path.join(os.tmpdir(), `packoldrelay-version-${process.pid}-${Date.now()}`);
  t.after(() => rmSync(versionDest, { recursive: true, force: true }));
  const version = runPack(root, versionCommit, versionDest);
  assert.notEqual(version.status, 0);
  assert.match(version.stderr, /build-version/);

  write(root, "relay/src/index.ts", 'import { outside } from "../../lib/outside.mjs";\nexport default { outside };\n');
  const outsideCommit = commitAll(root, "imports outside relay");
  const outsideDest = path.join(os.tmpdir(), `packoldrelay-outside-${process.pid}-${Date.now()}`);
  t.after(() => rmSync(outsideDest, { recursive: true, force: true }));
  const outside = runPack(root, outsideCommit, outsideDest);
  assert.notEqual(outside.status, 0);
  assert.match(outside.stderr, /outside relay/);
  assert.equal(existsSync(outsideDest), false);
});
