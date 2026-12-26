import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { REPO_ROOT, prepareCopy, prepareRelay, readVoiceAppId, renderSiteManifest, main } from "./copy/prepare.mjs";

function git(root, args) {
  const result = spawnSync("git", ["-C", root, ...args], { encoding: "utf8" });
  if (result.status !== 0) throw new Error(result.stderr || result.stdout);
  return result;
}

function commitAll(root, message = "fixture") {
  git(root, ["add", "-A"]);
  git(root, [
    "-c", "user.name=test",
    "-c", "user.email=test@example.invalid",
    "commit", "-q", "-m", message,
  ]);
}

function installFakeNpm(t, { failBuild = false } = {}) {
  const bin = mkdtempSync(path.join(os.tmpdir(), "golive-fake-bin-"));
  t.after(() => rmSync(bin, { recursive: true, force: true }));
  const npm = path.join(bin, "npm");
  writeFileSync(npm, `#!/bin/sh
if [ "$1" = "run" ] && [ "$2" = "build" ]; then
  ${failBuild ? "echo 'build failed on purpose' >&2; exit 1" : "mkdir -p build/standalone/vendor/pkg && printf '// standalone\\n' > build/standalone/server.js && printf 'module.exports = {};\\n' > build/standalone/vendor/pkg/index.js && exit 0"}
fi
echo "unexpected npm $*" >&2
exit 2
`);
  chmodSync(npm, 0o755);
  const previousPath = process.env.PATH;
  process.env.PATH = `${bin}${path.delimiter}${previousPath}`;
  t.after(() => {
    process.env.PATH = previousPath;
  });
}

function findEsbuild() {
  const candidates = [
    process.env.ESBUILD_BIN,
    "/opt/homebrew/lib/node_modules/wrangler/node_modules/esbuild/bin/esbuild",
    "/usr/local/lib/node_modules/wrangler/node_modules/esbuild/bin/esbuild",
    path.join(REPO_ROOT, "node_modules", ".bin", "esbuild"),
  ].filter(Boolean);
  return candidates.find((file) => existsSync(file)) || null;
}

function makeRepo(t, { voiceId = null, withEnv = true, withRelayMain = true } = {}) {
  const root = mkdtempSync(path.join(os.tmpdir(), "golive-prepare-repo-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const write = (rel, text) => {
    const file = path.join(root, rel);
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, text);
    return file;
  };
  write(".gitignore", ".env\n.env.*\nnode_modules/\n.build/\n.data/\nvoice-app.json\n");
  write("func.toml", 'func_id = "00000000-0000-4000-8000-000000000001"\nfunc_name = "live-should-not-ship"\n');
  write("server.mjs", "// server\n");
  write("lib/thing.mjs", "export const thing = 1;\n");
  write("relay/src/index.ts", "export default {};\n");
  write("relay/package.json", '{"name":"relay"}\n');
  write("relay/package-lock.json", '{"lockfileVersion":3}\n');
  for (const excluded of [".data/cache.db", "tests/thing.test.mjs", "test-caller/run.mjs", "docs/guide.md"]) {
    write(excluded, "do not ship\n");
  }
  if (withRelayMain) {
    write("golive/copy/relay/main.ts", 'import { RelayRoomActor } from "../../../relay/src/index.ts";\nexport { RelayRoomActor };\n');
  }
  write("golive/copy/site/func.toml", 'func_name = "site-manifest"\n');
  write("migrations/031_changeover_requests.sql", "create table changeover_requests (id text primary key);\n");
  write("build/standalone/server.mjs", "// standalone old\n");
  write("build/standalone/server.js", "// standalone old js\n");
  write("build/standalone/migrations/015_audit_history.sql", "-- stale\n");
  if (withEnv) {
    write(".env", "TELNYX_API_KEY=never\n");
    write(".env.production", "SECRET=never\n");
    write("relay/.env", "RELAY_SECRET=never\n");
  }
  write(".build/state.txt", "do not ship\n");
  write("node_modules/pkg/index.js", "module.exports = {};\n");
  write("relay/node_modules/pkg/index.js", "module.exports = {};\n");
  git(root, ["init", "-q"]);
  commitAll(root);
  const voiceFile = path.join(root, "voice-app.json");
  if (voiceId) writeFileSync(voiceFile, JSON.stringify({ id: voiceId }));
  return { root, voiceFile };
}

test("prepare writes ready-to-ship site and relay folders and leaves out secrets and heavy folders", async (t) => {
  installFakeNpm(t);
  const { root, voiceFile } = makeRepo(t, { voiceId: "1000000000000000005" });
  const setupDir = mkdtempSync(path.join(os.tmpdir(), "golive-prepare-out-"));
  t.after(() => rmSync(setupDir, { recursive: true, force: true }));

  const result = prepareCopy({ repoRoot: root, setupDir, voiceAppFile: voiceFile });
  assert.equal(result.voiceAppId, "1000000000000000005");
  assert.equal(result.siteDir, path.join(setupDir, "site"));
  assert.equal(result.relayDir, path.join(setupDir, "relay"));

  const siteManifest = readFileSync(path.join(result.siteDir, "func.toml"), "utf8");
  assert.match(siteManifest, /func_name = "contact-center-test"/);
  assert.match(siteManifest, /func_id = "00000000-0000-4000-8000-000000000011"/);
  assert.match(siteManifest, /id = "00000000-0000-4000-8000-000000000013"/);
  assert.match(siteManifest, /APP_PUBLIC_URL = "https:\/\/contact-center-staging\.example\.com"/);
  assert.match(siteManifest, /TELNYX_CONNECTION_ID = "1000000000000000005"/);
  assert.doesNotMatch(siteManifest, /<COPY_VOICE_APP_ID>/);
  assert.equal(siteManifest.includes("live-should-not-ship"), false);

  assert.equal(existsSync(path.join(result.siteDir, "server.mjs")), true);
  assert.equal(existsSync(path.join(result.siteDir, "lib/thing.mjs")), true);
  assert.equal(existsSync(path.join(result.siteDir, "relay/src/index.ts")), true);
  assert.equal(
    readFileSync(path.join(result.siteDir, "build/standalone/migrations/031_changeover_requests.sql"), "utf8"),
    "create table changeover_requests (id text primary key);\n",
  );
  assert.equal(existsSync(path.join(result.siteDir, "build/standalone/migrations/015_audit_history.sql")), false);
  assert.equal(readFileSync(path.join(result.siteDir, "build/standalone/server.js"), "utf8"), "// standalone\n");
  assert.equal(existsSync(path.join(result.siteDir, "build/standalone/vendor/pkg/index.js")), true);
  for (const excluded of [".env", ".env.production", ".git", ".build", "node_modules", ".data", "tests", "test-caller", "docs", "golive", "relay/.env", "relay/node_modules"]) {
    assert.equal(existsSync(path.join(result.siteDir, excluded)), false, `site must not include ${excluded}`);
  }

  const relayManifest = readFileSync(path.join(result.relayDir, "telnyx.toml"), "utf8");
  assert.match(relayManifest, /name = "contact-center-test-sound"/);
  assert.match(relayManifest, /func_id = "00000000-0000-4000-8000-000000000012"/);
  assert.match(relayManifest, /id = "00000000-0000-4000-8000-000000000013"/);
  const relayShort = git(root, ["rev-parse", "--short=12", "HEAD"]).stdout.trim();
  assert.match(
    readFileSync(path.join(result.relayDir, "relay/src/build-version.mjs"), "utf8"),
    new RegExp(`export const RELAY_BUILD_VERSION = "${relayShort}";`),
  );
  const mainTs = readFileSync(path.join(result.relayDir, "main.ts"), "utf8");
  assert.match(mainTs, /from "\.\/relay\/src\/index\.ts"/);
  assert.equal(existsSync(path.join(result.relayDir, "relay/src/index.ts")), true);
  assert.equal(existsSync(path.join(result.relayDir, "lib/thing.mjs")), true);
  for (const excluded of [".env", ".git", ".build", "relay/node_modules", "relay/.env"]) {
    assert.equal(existsSync(path.join(result.relayDir, excluded)), false, `relay must not include ${excluded}`);
  }
  const relayModules = path.join(result.relayDir, "node_modules");
  assert.equal(lstatSync(relayModules).isSymbolicLink(), true);
  assert.equal(realpathSync(relayModules), realpathSync(path.join(root, "relay", "node_modules")));
  assert.equal(JSON.parse(readFileSync(path.join(result.relayDir, "package.json"), "utf8")).type, "module");
});

test("prepared relay folder bundles with esbuild and no cursor folder", async (t) => {
  const setupDir = mkdtempSync(path.join(os.tmpdir(), "golive-prepare-bundle-"));
  t.after(() => rmSync(setupDir, { recursive: true, force: true }));
  const relayDir = prepareRelay({ repoRoot: REPO_ROOT, setupDir });
  assert.equal(existsSync(path.join(relayDir, "cursor")), false);
  assert.equal(lstatSync(path.join(relayDir, "node_modules")).isSymbolicLink(), true);
  assert.equal(JSON.parse(readFileSync(path.join(relayDir, "package.json"), "utf8")).type, "module");
  const esbuild = findEsbuild();
  assert.ok(esbuild, "esbuild binary is needed for the dry bundle test");
  const outfile = path.join(setupDir, "relay-bundle.mjs");
  const bundle = spawnSync(esbuild, [
    path.join(relayDir, "main.ts"),
    "--bundle",
    "--format=esm",
    "--platform=node",
    `--outfile=${outfile}`,
    "--log-level=error",
  ], { cwd: relayDir, encoding: "utf8", timeout: 120000 });
  assert.equal(bundle.status, 0, bundle.stderr || bundle.stdout);
  const text = readFileSync(outfile, "utf8");
  assert.ok(text.length > 1000, "bundle should contain the relay program");
  assert.doesNotMatch(text, /cursor\/identity/);
});

test("prepare keeps the voice app placeholder when voice-app.json is absent and copies symlinks as links", async (t) => {
  installFakeNpm(t);
  const { root } = makeRepo(t, { withEnv: false });
  const outside = mkdtempSync(path.join(os.tmpdir(), "golive-prepare-outside-"));
  t.after(() => rmSync(outside, { recursive: true, force: true }));
  writeFileSync(path.join(outside, "target.txt"), "outside");
  symlinkSync(outside, path.join(root, "linked-outside"));
  commitAll(root, "link");
  const setupDir = mkdtempSync(path.join(os.tmpdir(), "golive-prepare-out-"));
  t.after(() => rmSync(setupDir, { recursive: true, force: true }));

  const result = prepareCopy({ repoRoot: root, setupDir, voiceAppFile: path.join(root, "missing.json") });
  assert.equal(result.voiceAppId, null);
  assert.match(readFileSync(path.join(result.siteDir, "func.toml"), "utf8"), /TELNYX_CONNECTION_ID = "<COPY_VOICE_APP_ID>"/);
  const link = path.join(result.siteDir, "linked-outside");
  assert.equal(lstatSync(link).isSymbolicLink(), true);
  assert.equal(lstatSync(link).isDirectory(), false);
  assert.equal(readlinkSync(link), outside);
});

test("voice-app.json reader rejects invalid content and main never ships", async (t) => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "golive-prepare-bad-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, "voice-app.json");
  writeFileSync(file, "{not json");
  assert.throws(() => readVoiceAppId(file), /not valid JSON/);
  writeFileSync(file, JSON.stringify({ id: "bad id with spaces" }));
  assert.throws(() => readVoiceAppId(file), /unexpected voice application id/);
  assert.equal(renderSiteManifest("x <COPY_VOICE_APP_ID> y", "abc12345"), "x abc12345 y");

  const source = readFileSync(new URL("./copy/prepare.mjs", import.meta.url), "utf8");
  assert.match(source, /pack-site\.sh/);
  assert.doesNotMatch(source, /telnyx-edge/);
  assert.doesNotMatch(source, /["']ship["']/);
  const out = [];
  const code = await main(["--ship"], { write: (s) => out.push(s) });
  assert.equal(code, 1);
  const errors = [];
  const origError = process.stderr.write;
  process.stderr.write = (s) => { errors.push(String(s)); return true; };
  try {
    const bad = await main(["ship"]);
    assert.equal(bad, 1);
  } finally {
    process.stderr.write = origError;
  }
});

test("prepare makes the relay folder even when the site folder fails and says plainly which was made", async (t) => {
  installFakeNpm(t, { failBuild: true });
  const { root, voiceFile } = makeRepo(t, { voiceId: "1000000000000000005" });
  const setupDir = mkdtempSync(path.join(os.tmpdir(), "golive-prepare-out-"));
  t.after(() => rmSync(setupDir, { recursive: true, force: true }));

  const result = prepareCopy({ repoRoot: root, setupDir, voiceAppFile: voiceFile });
  assert.equal(result.relayMade, true);
  assert.equal(result.siteMade, false);
  assert.ok(result.siteError);
  assert.equal(existsSync(path.join(result.relayDir, "main.ts")), true);
  assert.equal(existsSync(path.join(result.siteDir, "func.toml")), false);

  const out = [];
  const err = [];
  const code = await main([], {
    prepareCopy: () => result,
    write: (s) => out.push(String(s)),
    writeError: (s) => err.push(String(s)),
  });
  assert.equal(code, 1);
  assert.match(out.join(""), /Relay folder made/);
  assert.match(err.join(""), /Site folder not made/);
});

test("prepare makes the site folder even when the relay folder fails and says plainly which was made", async (t) => {
  installFakeNpm(t);
  const { root, voiceFile } = makeRepo(t, {
    voiceId: "1000000000000000005",
    withRelayMain: false,
  });
  const setupDir = mkdtempSync(path.join(os.tmpdir(), "golive-prepare-out-"));
  t.after(() => rmSync(setupDir, { recursive: true, force: true }));

  const result = prepareCopy({ repoRoot: root, setupDir, voiceAppFile: voiceFile });
  assert.equal(result.siteMade, true);
  assert.equal(result.relayMade, false);
  assert.ok(result.relayError);
  assert.equal(existsSync(path.join(result.siteDir, "func.toml")), true);
  assert.equal(existsSync(path.join(result.relayDir, "main.ts")), false);

  const out = [];
  const err = [];
  const code = await main([], {
    prepareCopy: () => result,
    write: (s) => out.push(String(s)),
    writeError: (s) => err.push(String(s)),
  });
  assert.equal(code, 1);
  assert.match(out.join(""), /Site folder made/);
  assert.match(err.join(""), /Relay folder not made/);
});

test("prepare says plainly that both the site folder and the relay folder were made", async () => {
  const out = [];
  const err = [];
  const code = await main([], {
    prepareCopy: () => ({
      siteDir: "/tmp/copy-site",
      relayDir: "/tmp/copy-relay",
      voiceAppId: "1000000000000000005",
      siteMade: true,
      relayMade: true,
      siteError: null,
      relayError: null,
    }),
    write: (s) => out.push(String(s)),
    writeError: (s) => err.push(String(s)),
  });
  assert.equal(code, 0);
  assert.equal(err.length, 0);
  const text = out.join("");
  assert.match(text, /Site folder made: \/tmp\/copy-site/);
  assert.match(text, /Relay folder made: \/tmp\/copy-relay/);
});

test("prepare writes copy switches into both folders, off by default, and refuses anything but 0 or 1", async (t) => {
  installFakeNpm(t);
  const { root, voiceFile } = makeRepo(t, { voiceId: "1000000000000000005" });
  const run = (env) => {
    const setupDir = mkdtempSync(path.join(os.tmpdir(), "golive-prepare-switches-"));
    t.after(() => rmSync(setupDir, { recursive: true, force: true }));
    const result = prepareCopy({ repoRoot: root, setupDir, voiceAppFile: voiceFile, env });
    const read = (dir, rel) => readFileSync(path.join(result[dir], rel), "utf8");
    return { result, site: () => read("siteDir", "func.toml"), relay: () => read("relayDir", "telnyx.toml") };
  };
  const switches = (text) => Object.fromEntries([
    "CC_TRANSFERS", "CC_BUSY_LINES", "CC_CALLBACKS",
  ].map((key) => [key, (text.match(new RegExp(`^${key} = "([^"]*)"$`, "m")) || [])[1]]));

  const off = run({});
  assert.equal(off.result.siteMade, true);
  assert.equal(off.result.relayMade, true);
  assert.deepEqual(switches(off.site()), { CC_TRANSFERS: "0", CC_BUSY_LINES: "0", CC_CALLBACKS: "0" });
  assert.deepEqual(switches(off.relay()), { CC_TRANSFERS: "0", CC_BUSY_LINES: "0", CC_CALLBACKS: "0" });

  const on = run({ COPY_TRANSFERS: "1", COPY_BUSY_LINES: "1" });
  assert.deepEqual(switches(on.site()), { CC_TRANSFERS: "1", CC_BUSY_LINES: "1", CC_CALLBACKS: "0" });
  assert.deepEqual(switches(on.relay()), { CC_TRANSFERS: "1", CC_BUSY_LINES: "1", CC_CALLBACKS: "0" });

  const mixed = run({ COPY_TRANSFERS: "1", COPY_BUSY_LINES: "0" });
  assert.deepEqual(switches(mixed.site()), { CC_TRANSFERS: "1", CC_BUSY_LINES: "0", CC_CALLBACKS: "0" });
  assert.deepEqual(switches(mixed.relay()), { CC_TRANSFERS: "1", CC_BUSY_LINES: "0", CC_CALLBACKS: "0" });

  for (const bad of [{ COPY_TRANSFERS: "true" }, { COPY_TRANSFERS: "2" }, { COPY_TRANSFERS: "" }, { COPY_BUSY_LINES: "yes" }, { COPY_BUSY_LINES: " 1" }]) {
    const failed = run(bad);
    assert.equal(failed.result.siteMade, false, `site must be refused for ${JSON.stringify(bad)}`);
    assert.equal(failed.result.relayMade, false, `relay must be refused for ${JSON.stringify(bad)}`);
    assert.match(String(failed.result.siteError?.message), /must be 0 or 1/);
    assert.match(String(failed.result.relayError?.message), /must be 0 or 1/);
    assert.equal(existsSync(failed.result.siteDir), false);
    assert.equal(existsSync(failed.result.relayDir), false);
  }
});
