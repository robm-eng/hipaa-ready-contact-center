#!/usr/bin/env node
// Make the two release secrets and store them with telnyx-edge.
// Only names are ever printed, stored, or put in an error; values stay in
// memory and go straight to `telnyx-edge secrets add NAME VALUE`.
import crypto from "node:crypto";
import { spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const SECRET_NAMES = Object.freeze(["CENTER_SECRET", "CC_SESSION_SECRET"]);
export const SECRET_LENGTH = 48;
const ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";

export function makeSecret(length = SECRET_LENGTH) {
  let out = "";
  for (let i = 0; i < length; i += 1) out += ALPHABET[crypto.randomInt(0, ALPHABET.length)];
  return out;
}

function scrub(text, secrets) {
  let out = String(text ?? "");
  for (const value of secrets) {
    if (typeof value === "string" && value) out = out.split(value).join("<hidden>");
  }
  return out;
}

// `telnyx-edge secrets list` prints a table with SECRET ID and SECRET NAME.
// Names are the only field we read; a missing header is a refusal, not "empty".
export function parseSecretList(output) {
  const lines = String(output ?? "").split(/\r?\n/);
  const header = lines.findIndex((line) => /SECRET\s+NAME/i.test(line));
  if (header === -1) throw new Error("Could not read secret names from `secrets list`.");
  const names = new Set();
  for (const line of lines.slice(header + 1)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    if (/^-+/.test(trimmed)) continue;
    const cols = trimmed.split(/\s{2,}|\t/).filter(Boolean);
    if (cols.length >= 2) {
      names.add(cols[1].trim());
      continue;
    }
    // Fallback for single-space output (e.g. fake commands): id then name.
    const parts = trimmed.split(/\s+/);
    if (parts.length >= 2 && /^[0-9a-f-]{8,}$/i.test(parts[0])) names.add(parts[1]);
  }
  return names;
}

const DEFAULT_EDGE_BIN =
  "telnyx-edge";

function defaultRun(argv) {
  const cmd = process.env.TELNYX_EDGE_BIN || process.env.EDGE || DEFAULT_EDGE_BIN;
  const res = spawnSync(cmd, argv, { encoding: "utf8", env: process.env });
  if (res.error) {
    const err = new Error(res.error.code ? `Could not run ${path.basename(cmd)} (${res.error.code}).` : "Could not run the Telnyx CLI.");
    throw err;
  }
  return { status: res.status ?? 1, stdout: String(res.stdout ?? ""), stderr: String(res.stderr ?? "") };
}

export async function runKeys({
  argv = process.argv.slice(2),
  env = process.env,
  run = defaultRun,
  say = (s) => process.stdout.write(`${s}\n`),
  warn = (s) => process.stderr.write(`${s}\n`),
  isTTY = process.stdin.isTTY === true,
  make = makeSecret,
} = {}) {
  const args = [...argv];
  const dry = args.includes("--dry-run") || args.includes("--dry");
  const check = args.includes("--check");
  const unknown = args.filter((a) => !["--dry-run", "--dry", "--check", "--help", "-h"].includes(a));
  if (unknown.length) {
    warn("Refused: unknown arguments.");
    return 1;
  }
  if (args.includes("--help") || args.includes("-h")) {
    say("Usage: node golive/keys.mjs [--check] [--dry-run]");
    say("Creates CENTER_SECRET and CC_SESSION_SECRET (48 random characters each) and stores them with `telnyx-edge secrets add`. Values are never shown or written to a file.");
    return 0;
  }
  if (check && dry) {
    warn("Refused: choose --check or --dry-run, not both.");
    return 1;
  }
  // The real CLI is only run interactively by the owner. Dry runs are for
  // tests and print what would happen without touching the account.
  if (!dry && !check && !isTTY) {
    warn("Refused: run this yourself in a terminal (stdin is not a TTY).");
    return 1;
  }
  const secrets = [];
  try {
    const listed = await run(["secrets", "list"]);
    if (listed.status !== 0) {
      warn("Could not list secrets; nothing was changed.");
      return 1;
    }
    const existing = parseSecretList(listed.stdout);
    if (check) {
      for (const name of SECRET_NAMES) say(`${name}: ${existing.has(name) ? "present" : "missing"}`);
      return SECRET_NAMES.every((n) => existing.has(n)) ? 0 : 1;
    }
    const present = SECRET_NAMES.filter((n) => existing.has(n));
    if (present.length) {
      warn(`Refused: these secret names already exist: ${present.join(", ")}. Nothing was changed.`);
      return 1;
    }
    const values = SECRET_NAMES.map((name) => {
      const value = make();
      if (typeof value !== "string" || value.length !== SECRET_LENGTH) {
        throw new Error("Secret generation did not return 48 characters.");
      }
      secrets.push(value);
      return value;
    });
    for (let i = 0; i < SECRET_NAMES.length; i += 1) {
      const name = SECRET_NAMES[i];
      const value = values[i];
      if (dry) {
        // In dry mode, exercise the fake command path when one is supplied.
        // Without a fake command, print only the plan.
        if (env.TELNYX_EDGE_BIN) {
          const res = await run(["secrets", "add", name, value]);
          if (res.status !== 0) {
            warn(scrub(`Could not add ${name} (dry run).`, secrets));
            return 1;
          }
        }
        say(`Dry run: would store ${name} (${SECRET_LENGTH} characters).`);
        continue;
      }
      const res = await run(["secrets", "add", name, value]);
      if (res.status !== 0) {
        warn(scrub(`Could not store ${name}.`, secrets));
        return 1;
      }
      say(`Stored ${name}.`);
    }
    if (!dry) {
      const after = await run(["secrets", "list"]);
      const names = after.status === 0 ? parseSecretList(after.stdout) : new Set();
      for (const name of SECRET_NAMES) {
        if (!names.has(name)) {
          warn(`Could not confirm ${name} is listed after storing it.`);
          return 1;
        }
      }
      say("Both names are stored. The new values reach functions at the next ship.");
    }
    return 0;
  } catch (error) {
    warn(scrub(error?.message || "Secret setup failed.", secrets));
    return 1;
  }
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  runKeys().then((code) => { process.exitCode = code; }).catch(() => {
    process.stderr.write("Secret setup failed.\n");
    process.exitCode = 1;
  });
}
