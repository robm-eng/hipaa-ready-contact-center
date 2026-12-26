#!/usr/bin/env node
// Writes the two ready-to-ship copy folders (site and relay) outside the repo.
// Never ships and never copies .env, .git, .build or node_modules.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const COPY_DIR = HERE;
export const REPO_ROOT = path.resolve(HERE, "..", "..");
export const DEFAULT_SETUP_DIR = path.resolve(REPO_ROOT, "..", "copy-setup");
export const DEFAULT_VOICE_APP_FILE = path.join(HERE, "voice-app.json");
export const VOICE_PLACEHOLDER = "<COPY_VOICE_APP_ID>";
const PACK_SCRIPT = path.resolve(HERE, "..", "pack-site.sh");

const SKIP_NAMES = new Set([
  ".git",
  ".build",
  "node_modules",
  ".env",
  ".data",
  "tests",
  "test-caller",
  "docs",
]);
const COPY_MAIN_BRANCH = "golive/copy/relay/main.ts";
const COPY_MAIN_IMPORT = 'from "../../../relay/src/index.ts"';
const COPY_MAIN_IMPORT_READY = 'from "./relay/src/index.ts"';

function skipEntry(name) {
  return SKIP_NAMES.has(name) || name.startsWith(".env.");
}

export function readVoiceAppId(file = DEFAULT_VOICE_APP_FILE) {
  if (!fs.existsSync(file)) return null;
  let data;
  try {
    data = JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    throw new Error(`${file} is not valid JSON.`);
  }
  const value =
    typeof data === "string"
      ? data
      : data && typeof data === "object"
        ? data.id ?? data.application_id ?? data.voice_app_id
        : "";
  const id = String(value ?? "").trim();
  if (!id) throw new Error(`${file} does not contain a voice application id.`);
  if (!/^[A-Za-z0-9_-]{8,}$/.test(id)) {
    throw new Error(`${file} has an unexpected voice application id.`);
  }
  return id;
}

export function renderSiteManifest(text, voiceAppId = null) {
  return voiceAppId ? text.split(VOICE_PLACEHOLDER).join(voiceAppId) : text;
}

// Copy switches are off unless COPY_TRANSFERS=1 or COPY_BUSY_LINES=1 is set;
// anything other than exactly "0" or "1" is refused before any folder is made.
export function copySwitchValues(env = process.env) {
  const read = (name) => {
    const raw = env[name];
    if (raw === undefined) return "0";
    if (raw !== "0" && raw !== "1") {
      throw new Error(`Refused: ${name} must be 0 or 1 (got ${JSON.stringify(raw)}).`);
    }
    return raw;
  };
  return { transfers: read("COPY_TRANSFERS"), busyLines: read("COPY_BUSY_LINES") };
}

export function renderCopySwitches(text, values) {
  const wanted = {
    CC_TRANSFERS: values.transfers,
    CC_BUSY_LINES: values.busyLines,
    CC_CALLBACKS: "0",
  };
  let out = text;
  for (const [key, value] of Object.entries(wanted)) {
    const pattern = new RegExp(`^${key}\\s*=\\s*"[^"]*"\\s*$`, "gm");
    const found = out.match(pattern) || [];
    if (found.length !== 1) throw new Error(`${key} must appear once in the copy manifest.`);
    out = out.replace(pattern, `${key} = "${value}"`);
  }
  return out;
}

// Copy only real files and directories for the relay folder. Symlinks are
// recreated, never followed, so a link to node_modules can never drag its
// contents into a ship folder. The relay folder gets its own link to
// relay/node_modules so the ship bundler can find @telnyx/edge-runtime beside
// main.ts. The site folder is packed by golive/pack-site.sh above.
export function copyTree(src, dest, { skip = skipEntry } = {}) {
  const st = fs.lstatSync(src);
  if (st.isSymbolicLink()) {
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.symlinkSync(fs.readlinkSync(src), dest);
    return;
  }
  if (st.isDirectory()) {
    fs.mkdirSync(dest, { recursive: true });
    for (const name of fs.readdirSync(src)) {
      if (skip(name)) continue;
      copyTree(path.join(src, name), path.join(dest, name), { skip });
    }
    return;
  }
  if (st.isFile()) {
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.copyFileSync(src, dest);
  }
}

// The copy's site folder is packed by the same script the live site uses, with
// the copy manifest and its own func_id. Never ships.
export function prepareSite({
  repoRoot = REPO_ROOT,
  siteDir,
  voiceAppId = null,
  commit = "HEAD",
  env = process.env,
} = {}) {
  const switches = copySwitchValues(env);
  fs.mkdirSync(path.dirname(siteDir), { recursive: true });
  fs.rmSync(siteDir, { recursive: true, force: true });
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "golive-copy-manifest-"));
  try {
    const manifestFile = path.join(tempDir, "func.toml");
    const manifest = renderCopySwitches(
      renderSiteManifest(
        fs.readFileSync(path.join(HERE, "site", "func.toml"), "utf8"),
        voiceAppId,
      ),
      switches,
    );
    fs.writeFileSync(manifestFile, manifest);
    const result = spawnSync("bash", [PACK_SCRIPT, commit, siteDir], {
      cwd: repoRoot,
      env: {
        ...process.env,
        PACK_REPO: repoRoot,
        PACK_MANIFEST: manifestFile,
        PACK_EXPECT_FUNC_ID: "00000000-0000-4000-8000-000000000011",
        PACK_COPY: "1",
      },
      encoding: "utf8",
      maxBuffer: 32 * 1024 * 1024,
    });
    if (result.status !== 0) {
      const detail = String(result.stderr || result.stdout || "")
        .trim()
        .split("\n")
        .slice(-5)
        .join("\n");
      throw new Error(`pack-site.sh failed for the copy site${detail ? `: ${detail}` : ""}`);
    }
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
  // The standalone build reads migrations beside server.mjs; carry the current
  // migrations folder (including 031_changeover_requests.sql) into the copy's
  // build so import, export and check requests work on the copy without a secret.
  const sourceMigrations = path.join(repoRoot, "migrations");
  const standaloneMigrations = path.join(siteDir, "build", "standalone", "migrations");
  if (fs.existsSync(sourceMigrations) && fs.existsSync(path.join(siteDir, "build", "standalone"))) {
    fs.rmSync(standaloneMigrations, { recursive: true, force: true });
    fs.cpSync(sourceMigrations, standaloneMigrations, { recursive: true });
  }
  return siteDir;
}

function writeRelayVersion(relayDir, repoRoot, commit) {
  const result = spawnSync(
    "git",
    ["-C", repoRoot, "rev-parse", "--short=12", `${commit}^{commit}`],
    { encoding: "utf8" },
  );
  const short = String(result.stdout ?? "").trim();
  if (result.status !== 0 || !/^[0-9a-f]{12}$/.test(short)) {
    throw new Error(`cannot resolve relay commit ${commit}`);
  }
  const file = path.join(relayDir, "relay", "src", "build-version.mjs");
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(
    file,
    `// Generated by golive/copy/prepare.mjs. Do not edit.\nexport const RELAY_BUILD_VERSION = "${short}";\n`,
  );
}

export function prepareRelay({
  repoRoot = REPO_ROOT,
  setupDir = DEFAULT_SETUP_DIR,
  commit = "HEAD",
  env = process.env,
} = {}) {
  const switches = copySwitchValues(env);
  const relayDir = path.join(setupDir, "relay");
  fs.rmSync(relayDir, { recursive: true, force: true });
  fs.mkdirSync(relayDir, { recursive: true });
  fs.writeFileSync(
    path.join(relayDir, "telnyx.toml"),
    renderCopySwitches(
      fs.readFileSync(path.join(HERE, "relay", "telnyx.toml"), "utf8"),
      switches,
    ),
  );
  let main = fs.readFileSync(path.join(repoRoot, COPY_MAIN_BRANCH), "utf8");
  if (main.includes(COPY_MAIN_IMPORT)) {
    main = main.replace(COPY_MAIN_IMPORT, COPY_MAIN_IMPORT_READY);
  } else if (!main.includes(COPY_MAIN_IMPORT_READY)) {
    throw new Error(`${COPY_MAIN_BRANCH} has an unexpected relay import.`);
  }
  fs.writeFileSync(path.join(relayDir, "main.ts"), main);
  for (const rel of ["relay/src", "lib"]) {
    const src = path.join(repoRoot, rel);
    if (fs.existsSync(src)) copyTree(src, path.join(relayDir, rel));
  }
  writeRelayVersion(relayDir, repoRoot, commit);
  for (const name of ["package.json", "package-lock.json"]) {
    const src = path.join(repoRoot, "relay", name);
    if (fs.existsSync(src)) fs.copyFileSync(src, path.join(relayDir, name));
  }
  // The ship bundler loads @telnyx/edge-runtime from node_modules beside
  // main.ts. Link the existing relay dependencies without copying them.
  const relayModules = path.join(repoRoot, "relay", "node_modules");
  if (fs.existsSync(relayModules)) {
    fs.symlinkSync(relayModules, path.join(relayDir, "node_modules"));
  }
  // ESM entry files need "type": "module" in the folder's package.json.
  const relayPackage = path.join(relayDir, "package.json");
  if (fs.existsSync(relayPackage)) {
    try {
      const pkg = JSON.parse(fs.readFileSync(relayPackage, "utf8"));
      if (pkg && typeof pkg === "object" && pkg.type !== "module") {
        pkg.type = "module";
        fs.writeFileSync(relayPackage, `${JSON.stringify(pkg, null, 2)}\n`);
      }
    } catch {
      // Leave an unreadable package.json alone; the bundle test will report it.
    }
  }
  return relayDir;
}

export function prepareCopy({
  repoRoot = REPO_ROOT,
  setupDir = DEFAULT_SETUP_DIR,
  voiceAppFile = DEFAULT_VOICE_APP_FILE,
  commit = "HEAD",
  env = process.env,
} = {}) {
  const siteDir = path.join(setupDir, "site");
  const relayDir = path.join(setupDir, "relay");
  fs.mkdirSync(setupDir, { recursive: true });

  // The relay folder and the site folder are made independently: one failing
  // never stops the other, and the caller says plainly which was made.
  let relayError = null;
  try {
    prepareRelay({ repoRoot, setupDir, commit, env });
  } catch (error) {
    relayError = error;
  }
  let voiceAppId = null;
  let siteError = null;
  try {
    voiceAppId = readVoiceAppId(voiceAppFile);
    prepareSite({ repoRoot, siteDir, voiceAppId, commit, env });
  } catch (error) {
    siteError = error;
  }

  return {
    siteDir,
    relayDir,
    voiceAppId,
    siteMade: siteError === null,
    relayMade: relayError === null,
    siteError,
    relayError,
  };
}

export async function main(
  argv = process.argv.slice(2),
  {
    prepareCopy: run = prepareCopy,
    write = (text) => process.stdout.write(text),
    writeError = (text) => process.stderr.write(text),
  } = {},
) {
  if (argv.length === 1 && (argv[0] === "--help" || argv[0] === "-h")) {
    write(
      "Usage: node golive/copy/prepare.mjs\n" +
        "Writes ready-to-ship copy folders to ../copy-setup/site and ../copy-setup/relay.\n" +
        "Makes the relay folder and the site folder independently and says which was made.\n" +
        "Requires a clean git tree for tracked files; the site folder is packed by golive/pack-site.sh. Never ships.\n",
    );
    return 0;
  }
  if (argv.length) {
    writeError("Refused: unknown arguments.\n");
    return 1;
  }
  try {
    const result = await run();
    const errorLine = (error) => String(error?.message || error || "unknown error").trim();
    let failed = false;
    if (result.relayMade) {
      write(`Relay folder made: ${result.relayDir}\n`);
    } else {
      failed = true;
      writeError(`Relay folder not made: ${result.relayDir}\n${errorLine(result.relayError)}\n`);
    }
    if (result.siteMade) {
      write(`Site folder made: ${result.siteDir}\n`);
    } else {
      failed = true;
      writeError(`Site folder not made: ${result.siteDir}\n${errorLine(result.siteError)}\n`);
    }
    if (result.siteMade) {
      if (result.voiceAppId) {
        write("Voice application id filled into the site manifest.\n");
      } else {
        write(
          "Voice application id is not known yet; the site manifest still has <COPY_VOICE_APP_ID>.\n" +
            "Run `node golive/setup-copy.mjs`, then run this again. Nothing was shipped.\n",
        );
      }
    }
    return failed ? 1 : 0;
  } catch (error) {
    writeError(`${error?.message || error}\n`);
    return 1;
  }
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  main()
    .then((code) => { process.exitCode = code; })
    .catch((error) => {
      process.stderr.write(`${error?.message || error}\n`);
      process.exitCode = 1;
    });
}
