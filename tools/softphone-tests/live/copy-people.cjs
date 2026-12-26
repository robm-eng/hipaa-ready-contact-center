#!/usr/bin/env node
// Creates the made-up staff logins used by the copy tests (first run only).
// Reads the first-admin setup password from ../copy-setup/test-login.json and
// never prints it or any password. Saves random person passwords in
// ../copy-setup/calls/people.json (mode 0600). A second run finds the file
// and changes nothing.
"use strict";
const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const copy = require("../copy.cjs");
const config = require("../config.cjs");

const STAFF_USERNAMES = Object.freeze({
  maya: "cc_maya",
  luis: "cc_luis",
  priya: "cc_priya",
  owen: "cc_owen",
});
const ADMIN_USERNAME = "cc_admin";

function say(line = "") {
  console.log(line);
}

function randomPassword() {
  // 24+ chars, always above the app's 8-char minimum.
  return "Cc-" + crypto.randomBytes(18).toString("base64url");
}

function targetSite(env = process.env, override = "") {
  const local = copy.isLocalRehearsal(env);
  const site = String(override || env.SOFTPHONE_APP_URL || (local ? "" : copy.COPY_SITE_URL)).replace(/\/+$/, "");
  if (!site) throw copy.refuse("copy site address is required (SOFTPHONE_APP_URL or --app-url)");
  if (copy.isLiveAddress(site)) throw copy.refuse("copy-people refused live site address");
  if (local) {
    if (!copy.isLoopback(site)) throw copy.refuse("local copy rehearsal may only use a loopback site address");
  } else if (copy.canonicalUrl(site) !== copy.canonicalUrl(copy.COPY_SITE_URL)) {
    throw copy.refuse("copy-people may only target " + copy.COPY_SITE_URL);
  }
  return site;
}

function setupPasswordFromFile(file) {
  if (!fs.existsSync(file)) throw copy.refuse("copy test-login file missing: " + file);
  let doc;
  try {
    doc = JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    throw copy.refuse("copy test-login file is not valid JSON");
  }
  const value = String(doc?.setup_password ?? doc?.COPY_SETUP_PASSWORD ?? doc?.password ?? "").trim();
  if (!value) throw copy.refuse("copy test-login file has no setup password");
  const site = String(doc?.site ?? doc?.url ?? "").trim();
  if (site && copy.isLiveAddress(site)) throw copy.refuse("copy test-login file names live site");
  return value;
}

function cookiesFromResponse(res) {
  const list = typeof res.headers.getSetCookie === "function" ? res.headers.getSetCookie() : [res.headers.get("set-cookie") || ""];
  return list
    .map((c) => String(c || "").split(";")[0].trim())
    .filter(Boolean)
    .join("; ");
}

async function requestJson(base, method, apiPath, { body = null, cookie = "", timeoutMs = 20000 } = {}) {
  const res = await fetch(base + apiPath, {
    method,
    headers: {
      Accept: "application/json",
      ...(body ? { "content-type": "application/json" } : {}),
      ...(cookie ? { cookie } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
    redirect: "manual",
    signal: AbortSignal.timeout(timeoutMs),
    cache: "no-store",
  });
  const raw = await res.text();
  let json = {};
  try {
    json = raw ? JSON.parse(raw) : {};
  } catch {}
  return { status: res.status, ok: res.ok, json, cookie: cookiesFromResponse(res) };
}

function loadPeople(file = copy.copyPeoplePath()) {
  if (!fs.existsSync(file)) return null;
  let doc;
  try {
    doc = JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    throw copy.refuse("people file is not valid JSON: " + file);
  }
  if (!doc || typeof doc !== "object" || !doc.people || typeof doc.people !== "object") {
    throw copy.refuse("people file is not complete: " + file);
  }
  return doc;
}

function peopleComplete(doc) {
  if (!doc?.people) return false;
  for (const [key, staff] of Object.entries(config.STAFF)) {
    const person = doc.people[key];
    if (!person?.username || !person?.password || !person?.agentId) return false;
    if (person.agentId !== staff.agentId) return false;
  }
  return true;
}

// Loads saved person credentials for staff-browser/scenario. Returns null when
// no people file exists (e.g. non-copy runs).
function staffCredentials(key, file = copy.copyPeoplePath()) {
  const doc = loadPeople(file);
  if (!doc) return null;
  const person = doc.people[key];
  if (!person?.username || !person?.password) throw copy.refuse(`people file has no credentials for ${key}`);
  return { username: person.username, password: person.password, agentId: person.agentId, personId: person.personId || null };
}

function writePeopleFile(file, doc) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = file + "." + process.pid + ".tmp";
  fs.writeFileSync(tmp, JSON.stringify(doc, null, 2) + "\n", { mode: 0o600 });
  try {
    fs.chmodSync(tmp, 0o600);
  } catch {}
  fs.renameSync(tmp, file);
  try {
    fs.chmodSync(file, 0o600);
  } catch {}
}

async function run({ appUrl = "", peopleFile = "", testLoginFile = "", env = process.env } = {}) {
  if (!copy.copyMode(env) && env.SOFTPHONE_COPY_PEOPLE_REHEARSAL !== "1") {
    throw copy.refuse("copy-people runs only in copy mode (COPY_TEST=1)");
  }
  const site = targetSite(env, appUrl);
  const outFile = peopleFile || copy.copyPeoplePath(env);
  const existing = loadPeople(outFile);
  if (existing) {
    if (!peopleComplete(existing)) throw copy.refuse("people file exists but is incomplete: " + outFile);
    say(`People file already exists: ${outFile}`);
    say("Nothing changed. Saved logins: " + Object.keys(config.STAFF).map((k) => `${k}=${existing.people[k].username}`).join(", "));
    return { action: "unchanged", file: outFile, site };
  }
  const loginFile = testLoginFile || copy.copyTestLoginPath(env);
  const setupPassword = setupPasswordFromFile(loginFile);
  const local = copy.isLocalRehearsal(env);

  // 1. First admin (setup password from the owner-only file; never printed).
  const adminPassword = randomPassword();
  const first = await requestJson(site, "POST", "/api/auth/first-admin", {
    body: {
      setup_password: setupPassword,
      username: ADMIN_USERNAME,
      display_name: "Copy Admin",
      password: adminPassword,
    },
  });
  if (!first.ok) {
    if (first.status === 409 && first.json?.code === "ADMIN_EXISTS") {
      throw copy.refuse("a first admin already exists on the copy but people.json is missing; refusing to take over an existing login");
    }
    throw copy.refuse(`first admin creation failed (status ${first.status}${first.json?.code ? " " + first.json.code : ""})`);
  }
  const adminCookie = first.cookie;
  if (!adminCookie) throw copy.refuse("first admin response had no session cookie");

  // 2. Read seeded staff profiles and lines.
  const listed = await requestJson(site, "GET", "/api/people", { cookie: adminCookie });
  if (!listed.ok) throw copy.refuse(`could not read people/profiles (status ${listed.status})`);
  const profiles = Array.isArray(listed.json?.profiles) ? listed.json.profiles : [];
  const lines = Array.isArray(listed.json?.lines) ? listed.json.lines : [];

  const people = {};
  for (const [key, staff] of Object.entries(config.STAFF)) {
    const profile = profiles.find((p) => p.id === staff.agentId);
    if (!profile) throw copy.refuse(`seeded staff profile ${staff.agentId} not found on the copy`);
    if (profile.linked_person) throw copy.refuse(`staff profile ${staff.agentId} already has a login on the copy; refusing to change it`);
    const username = STAFF_USERNAMES[key];
    const displayName = profile.display_name || staff.name;
    const created = await requestJson(site, "POST", "/api/people", {
      cookie: adminCookie,
      body: {
        kind: "create",
        username,
        display_name: displayName,
        role: "agent",
        takes_calls: true,
        profile: "existing",
        staff_id: staff.agentId,
      },
    });
    if (!created.ok) throw copy.refuse(`could not create person ${username} (status ${created.status}${created.json?.code ? " " + created.json.code : ""})`);
    const tempPassword = String(created.json?.temp_password || "");
    if (!tempPassword) throw copy.refuse(`person creation for ${username} returned no temporary password`);
    const row = Array.isArray(created.json?.people) ? created.json.people.find((p) => p.username === username) : null;
    if (!row?.id) throw copy.refuse(`person creation for ${username} returned no person id`);

    // 3. Sign in with the temporary password and replace it with a random one.
    const signIn = await requestJson(site, "POST", "/api/auth/sign-in", {
      body: { username, password: tempPassword },
    });
    if (!signIn.ok || !signIn.cookie) throw copy.refuse(`temporary sign-in failed for ${username} (status ${signIn.status})`);
    const finalPassword = randomPassword();
    const changed = await requestJson(site, "POST", "/api/auth/change-password", {
      cookie: signIn.cookie,
      body: { new_password: finalPassword },
    });
    if (!changed.ok) throw copy.refuse(`password change failed for ${username} (status ${changed.status})`);
    people[key] = {
      agentId: staff.agentId,
      personId: row.id,
      username,
      displayName,
      password: finalPassword,
    };
  }

  const doc = {
    version: 1,
    siteUrl: local ? site : copy.COPY_SITE_URL,
    createdAt: new Date().toISOString(),
    admin: {
      username: ADMIN_USERNAME,
      displayName: "Copy Admin",
      personId: first.json?.person?.id || null,
      password: adminPassword,
    },
    people,
    seededLines: lines.length,
  };
  writePeopleFile(outFile, doc);
  say(`Created first admin and ${Object.keys(people).length} staff logins on the copy site.`);
  say("Saved: " + outFile + " (mode 600)");
  say("Logins: " + Object.keys(config.STAFF).map((k) => `${k}=${people[k].username}`).join(", "));
  return { action: "created", file: outFile, site, people: Object.keys(people) };
}

module.exports = {
  run,
  loadPeople,
  peopleComplete,
  staffCredentials,
  STAFF_USERNAMES,
  ADMIN_USERNAME,
};

if (require.main === module) {
  const args = config.parseArgs();
  run({
    appUrl: typeof args["app-url"] === "string" ? args["app-url"] : "",
    peopleFile: typeof args["people-file"] === "string" ? args["people-file"] : "",
    testLoginFile: typeof args["test-login"] === "string" ? args["test-login"] : "",
  })
    .then(() => process.exit(0))
    .catch((error) => {
      console.error(String(error?.message || error).slice(0, 300));
      process.exit(error?.refused ? 2 : 1);
    });
}
