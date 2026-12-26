import { readFileSync } from "node:fs";

function fileBuildVersion() {
  try {
    const raw = readFileSync(new URL("./build-version.txt", import.meta.url), "utf8").trim();
    return /^[A-Za-z0-9._-]+$/.test(raw) ? raw : "";
  } catch {
    return "";
  }
}

// Never invent a time stamp here: Next loads this config several times in one
// build, so a clock value gives the page and the server different versions and
// every page gets stuck asking to reload. One fixed "dev" keeps them equal.
export const buildVersion =
  String(process.env.CC_BUILD_VERSION ?? "").trim() ||
  fileBuildVersion() ||
  "dev";

/** @type {import('next').NextConfig} */
const nextConfig = {
  distDir: "build",
  output: "standalone",
  env: {
    NEXT_PUBLIC_BUILD_VERSION: buildVersion,
    NEXT_PUBLIC_PAGE_VERSION_MARK: `cc-page-version:${buildVersion}`,
  },
  outputFileTracingExcludes: {
    "/*": ["./node_modules/sharp/**/*", "./node_modules/@img/**/*"],
    "next-server": ["./node_modules/sharp/**/*", "./node_modules/@img/**/*"],
  },
  poweredByHeader: false,
  devIndicators: false,
};

export default nextConfig;
