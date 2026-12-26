#!/usr/bin/env node
// Read-only release check. It reads the commit from the running site
// (/health pageVersion) and the running sound program (/health relayVersion),
// compares both with the released commit, and checks with git fetch (no push)
// that the commit is on the private GitHub remote.
import { spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { LIVE } from "./check-live.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = path.resolve(HERE, "..");
export const GITHUB_REMOTE = "github";

function git(repoRoot, args, timeoutMs = 120000) {
  const result = spawnSync("git", ["-C", repoRoot, ...args], {
    encoding: "utf8",
    timeout: timeoutMs,
    maxBuffer: 16 * 1024 * 1024,
  });
  if (result.error) {
    return { ok: false, out: "", err: result.error.code || result.error.message };
  }
  return {
    ok: result.status === 0,
    out: result.stdout ?? "",
    err: String(result.stderr ?? "").trim(),
  };
}

function clean(value, limit = 80) {
  return String(value ?? "").replace(/[\r\n\t]+/g, " ").replace(/\s+/g, " ").trim().slice(0, limit);
}

async function readCommit(url, field, fetchImpl) {
  let response;
  try {
    response = await fetchImpl(url, {
      method: "GET",
      headers: { accept: "application/json" },
      redirect: "manual",
      signal: AbortSignal.timeout(20000),
    });
  } catch (error) {
    const timedOut = error?.name === "TimeoutError" || error?.name === "AbortError";
    return { error: timedOut ? "timed out" : clean(error?.message || "request failed", 120) };
  }
  let body = null;
  try {
    body = await response.json();
  } catch {
    body = null;
  }
  if (response.status !== 200) return { error: `HTTP ${response.status}` };
  if (!body || typeof body !== "object") return { error: "no JSON answer" };
  return { commit: clean(body[field], 80) };
}

function resolveReleased(repoRoot, commitArg) {
  const arg = clean(commitArg, 80);
  if (!arg) return { error: "no released commit given" };
  const rev = git(repoRoot, ["rev-parse", "--verify", "--quiet", `${arg}^{commit}`], 20000);
  if (!rev.ok) return { error: `cannot resolve ${arg}` };
  const full = rev.out.trim();
  const shortRes = git(repoRoot, ["rev-parse", "--short=12", full], 20000);
  const short = shortRes.ok ? shortRes.out.trim() : full.slice(0, 12);
  return { full, short };
}

function compareLine(label, result, expected) {
  if (result.error) {
    return { ok: false, line: `${label} commit: not read (${result.error})` };
  }
  if (!result.commit) {
    return { ok: false, line: `${label} commit: missing (released ${expected})` };
  }
  if (result.commit === expected) {
    return { ok: true, line: `${label} commit: ${result.commit} matches ${expected}` };
  }
  return {
    ok: false,
    line: `${label} commit: ${result.commit} does not match ${expected}`,
  };
}

export async function checkReleaseMatch({
  commit,
  siteUrl = LIVE.siteUrl,
  relayUrl = LIVE.relayUrl,
  repoRoot = REPO_ROOT,
  remote = GITHUB_REMOTE,
  fetchImpl = globalThis.fetch,
} = {}) {
  const siteBase = String(siteUrl ?? "").replace(/\/+$/, "");
  const relayBase = String(relayUrl ?? "").replace(/\/+$/, "");
  const healthPromise = Promise.all([
    readCommit(`${siteBase}/health`, "pageVersion", fetchImpl),
    readCommit(`${relayBase}/health`, "relayVersion", fetchImpl),
  ]);
  const fetchRes = git(repoRoot, ["fetch", remote], 120000);
  const released = resolveReleased(repoRoot, commit);
  const expected = released.short || clean(commit, 80) || "(missing)";
  const [siteRes, relayRes] = await healthPromise;
  const site = compareLine("site", siteRes, expected);
  const relay = compareLine("sound program", relayRes, expected);
  let github;
  if (!fetchRes.ok) {
    github = {
      ok: false,
      line: `github remote: could not fetch ${remote} (${clean(fetchRes.err || "git fetch failed", 120)})`,
    };
  } else if (released.error) {
    github = { ok: false, line: `github remote: ${released.error}` };
  } else {
    const contains = git(repoRoot, ["branch", "--remotes", "--contains", released.full], 30000);
    const branches = contains.ok
      ? contains.out
          .split(/\r?\n/)
          .map((line) => line.trim().replace(/^\*\s*/, ""))
          .filter(
            (line) => line.startsWith(`${remote}/`) || line.startsWith(`remotes/${remote}/`),
          )
      : [];
    if (!contains.ok) {
      github = {
        ok: false,
        line: `github remote: could not check ${expected} (${clean(contains.err || "git branch failed", 120)})`,
      };
    } else if (branches.length > 0) {
      github = { ok: true, line: `github remote: ${expected} is on ${remote}` };
    } else {
      github = { ok: false, line: `github remote: ${expected} is not on ${remote}` };
    }
  }
  const lines = [site.line, relay.line, github.line];
  return {
    ok: site.ok && relay.ok && github.ok,
    lines,
    site: siteRes.commit ?? null,
    relay: relayRes.commit ?? null,
    released: expected,
  };
}

function parseArgs(argv) {
  const out = {
    commit: "",
    siteUrl: LIVE.siteUrl,
    relayUrl: LIVE.relayUrl,
    repoRoot: REPO_ROOT,
    help: false,
    error: null,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--help" || arg === "-h") {
      out.help = true;
    } else if (arg === "--site" || arg === "--relay" || arg === "--repo") {
      const value = argv[i + 1];
      if (value === undefined || value.startsWith("--")) {
        out.error = `${arg} needs a value.`;
        break;
      }
      if (arg === "--site") out.siteUrl = value;
      else if (arg === "--relay") out.relayUrl = value;
      else out.repoRoot = value;
      i += 1;
    } else if (arg.startsWith("--site=")) {
      out.siteUrl = arg.slice("--site=".length);
    } else if (arg.startsWith("--relay=")) {
      out.relayUrl = arg.slice("--relay=".length);
    } else if (arg.startsWith("--repo=")) {
      out.repoRoot = arg.slice("--repo=".length);
    } else if (!arg.startsWith("-") && !out.commit) {
      out.commit = arg;
    } else {
      out.error = `Unknown argument: ${arg}`;
    }
  }
  if (!out.help && !out.error && !out.commit) {
    out.error = "A released commit argument is required.";
  }
  return out;
}

const HELP = `Usage: node golive/release-match.mjs <release-commit> [--site URL] [--relay URL] [--repo DIR]

Read-only check that the running site (/health pageVersion) and the running
sound program (/health relayVersion) report the released commit, and that git
fetch finds that commit on the private GitHub remote (no push). It prints one
line for each check and exits 1 on any difference.`;

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    console.log(HELP);
  } else if (args.error) {
    console.error(`NOT OK: ${args.error}`);
    console.error(HELP);
    process.exitCode = 2;
  } else {
    try {
      const report = await checkReleaseMatch(args);
      for (const line of report.lines) console.log(line);
      process.exitCode = report.ok ? 0 : 1;
    } catch (error) {
      console.error(`NOT OK: ${clean(error?.message || "the release match check failed", 180)}`);
      process.exitCode = 1;
    }
  }
}
