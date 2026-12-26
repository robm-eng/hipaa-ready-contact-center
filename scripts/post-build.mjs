import { cpSync, existsSync, lstatSync, readdirSync, realpathSync, renameSync, rmSync } from "node:fs";
import { join } from "node:path";

const buildRoot = "build";
const standalone = join(buildRoot, "standalone");

if (!existsSync(standalone)) {
  console.error(`post-build: ${standalone} is missing; next build did not produce standalone output.`);
  process.exit(1);
}

function stripEnvFiles(dir) {
  for (const entry of readdirSync(dir)) {
    const path = join(dir, entry);
    const stats = lstatSync(path);
    if (stats.isSymbolicLink()) continue;
    if (stats.isDirectory()) {
      stripEnvFiles(path);
    } else if (entry === ".env" || entry.startsWith(".env.")) {
      rmSync(path, { force: true });
    }
  }
}

// Next copies .env and .env.production into standalone output. Secrets must never
// be packaged by the build; runtime variables arrive from the host environment.
stripEnvFiles(standalone);

// Older builds copied repository docs into standalone output. Keep the
// standalone build free of docs markdown even when build/ is reused.
rmSync(join(standalone, "docs"), { recursive: true, force: true });

// Ship leaves out every folder named node_modules, including the copy inside
// standalone output. Keep the traced runtime dependencies under a different name
// and point Node at them through NODE_PATH in server.mjs.
const modulesDir = join(standalone, "node_modules");
const vendorDir = join(standalone, "vendor");
let modulesSymlink = false;
try {
  modulesSymlink = lstatSync(modulesDir).isSymbolicLink();
} catch {
  modulesSymlink = false;
}
const copyModules = process.env.CC_STANDALONE_COPY_MODULES === "1";
if (modulesSymlink && copyModules) {
  // A self-contained standalone from a shared install (local test starts)
  // opts in explicitly. Normal builds and pack-site keep the symlink so the
  // packed folder stays small; Telnyx builds the site again from source.
  let realModules = null;
  try {
    realModules = realpathSync(modulesDir);
  } catch {
    realModules = null;
  }
  if (!realModules || !existsSync(join(realModules, "next"))) {
    realModules = realpathSync(join(process.cwd(), "node_modules"));
  }
  rmSync(vendorDir, { recursive: true, force: true });
  rmSync(modulesDir, { force: true });
  cpSync(realModules, vendorDir, { recursive: true, dereference: true });
} else if (modulesSymlink) {
  // Keep the symlink itself; never copy the shared libraries into the build.
  rmSync(vendorDir, { recursive: true, force: true });
  renameSync(modulesDir, vendorDir);
} else if (existsSync(modulesDir)) {
  rmSync(vendorDir, { recursive: true, force: true });
  renameSync(modulesDir, vendorDir);
}

const staticDir = join(buildRoot, "static");
if (existsSync(staticDir)) {
  cpSync(staticDir, join(standalone, buildRoot, "static"), { recursive: true });
}

// Public assets (ring tones, icons) are served from <standalone>/public.
// Next's standalone trace does not copy them, so copy public/ explicitly.
if (existsSync("public")) {
  cpSync("public", join(standalone, "public"), { recursive: true });
}

// lib/db.mjs reads migrations/*.sql from the working directory. Copy them so a
// fresh standalone start can create its schema (local SQLite and Edge SQLDB).
cpSync("migrations", join(standalone, "migrations"), { recursive: true });

// Keep only the standalone folder in the build output. The other build folders
// are duplicates or cache and are not needed at runtime.
for (const entry of readdirSync(buildRoot)) {
  if (entry === "standalone") continue;
  rmSync(join(buildRoot, entry), { recursive: true, force: true });
}

console.log("post-build: standalone output ready in build/standalone");
