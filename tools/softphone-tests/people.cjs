// Live person logins for the softphone tests.
//
// SOFTPHONE_PEOPLE_FILE points at a JSON file outside the repo, mode 0600:
//   { "maya": { "username": "...", "password": "...", "agentId": "...", "name": "..." } }
// It is only used for a real live sign-in page that asks for a username.
// The file contents are never printed, logged, or put in results.
"use strict";
const fs = require("node:fs");
const path = require("node:path");
const { STAFF } = require("./config.cjs");

const REPO_ROOT = path.resolve(__dirname, "..", "..");
const REQUIRED_FIELDS = ["username", "password", "agentId", "name"];

function refuse(message) {
  const error = new Error("REFUSED: " + message);
  error.refused = true;
  return error;
}

function isInside(root, target) {
  const rel = path.relative(root, target);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

function peopleFileFromEnv(env = process.env) {
  const raw = env && typeof env.SOFTPHONE_PEOPLE_FILE === "string" ? env.SOFTPHONE_PEOPLE_FILE.trim() : "";
  return raw || "";
}

function isLocalEnv(env = process.env) {
  return Boolean(env && (env.SOFTPHONE_LOCAL === "1" || env.SOFTPHONE_FAKE_TELNYX_URL));
}

// True only for a live (not copy, not local rehearsal) run with the file set.
// Copy and local behavior is unchanged even if the variable is in the env.
function shouldUsePeopleFile({ live = false, copy = false, env = process.env } = {}) {
  if (!live || copy) return false;
  if (isLocalEnv(env)) return false;
  return Boolean(peopleFileFromEnv(env));
}

// Loads and validates the people file. Returns null when the variable is unset.
// With staffKey, returns that person's {username, password, agentId, name}.
// Errors name the path/staff key/reason only, never a username or password.
function loadPeopleFile({ env = process.env, staffKey = "", repoRoot = REPO_ROOT } = {}) {
  const envPath = peopleFileFromEnv(env);
  if (!envPath) return null;
  const resolved = path.resolve(envPath);
  let stat;
  try {
    stat = fs.statSync(resolved);
  } catch {
    throw refuse("people file is missing or unreadable: " + resolved);
  }
  if (!stat.isFile()) throw refuse("people file is not a regular file: " + resolved);
  let real;
  try {
    real = fs.realpathSync(resolved);
  } catch {
    throw refuse("people file is missing or unreadable: " + resolved);
  }
  let rootReal = repoRoot;
  try {
    rootReal = fs.realpathSync(repoRoot);
  } catch {}
  if (isInside(repoRoot, resolved) || isInside(rootReal, real)) {
    throw refuse("people file must be outside the repo: " + resolved);
  }
  const mode = stat.mode & 0o777;
  if (mode !== 0o600) {
    throw refuse(`people file must be mode 600 (only you can read it), found ${mode.toString(8).padStart(3, "0")}: ${resolved}`);
  }
  let doc;
  try {
    doc = JSON.parse(fs.readFileSync(resolved, "utf8"));
  } catch {
    throw refuse("people file is not valid JSON: " + resolved);
  }
  if (!doc || typeof doc !== "object" || Array.isArray(doc)) {
    throw refuse("people file must be a flat object keyed by staff name: " + resolved);
  }
  const keys = Object.keys(doc);
  for (const key of keys) {
    if (!Object.prototype.hasOwnProperty.call(STAFF, key)) {
      throw refuse("people file has an unknown staff key; expected a flat object keyed by " + Object.keys(STAFF).join(", ") + ": " + resolved);
    }
    const entry = doc[key];
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
      throw refuse(`people file entry ${key} is not an object: ` + resolved);
    }
    for (const field of REQUIRED_FIELDS) {
      if (typeof entry[field] !== "string" || !entry[field].trim()) {
        throw refuse(`people file entry ${key} is missing ${field}: ` + resolved);
      }
    }
  }
  const people = {};
  for (const key of keys) {
    const entry = doc[key];
    people[key] = {
      username: entry.username.trim(),
      password: entry.password,
      agentId: entry.agentId.trim(),
      name: entry.name.trim(),
    };
  }
  if (!staffKey) return people;
  if (!Object.prototype.hasOwnProperty.call(people, staffKey)) {
    throw refuse(`people file has no entry for ${staffKey}: ` + resolved);
  }
  return people[staffKey];
}

// Effective staff identity for the browser: the people file wins for username,
// agentId, and name (live staff ids/names may differ); test voice/marker stay.
function effectiveStaffInfo(staffKey, info = STAFF[staffKey], people = null) {
  if (!people) return info;
  return {
    ...info,
    username: people.username,
    agentId: people.agentId,
    name: people.name,
  };
}

module.exports = {
  REPO_ROOT,
  REQUIRED_FIELDS,
  peopleFileFromEnv,
  isLocalEnv,
  shouldUsePeopleFile,
  loadPeopleFile,
  effectiveStaffInfo,
};
