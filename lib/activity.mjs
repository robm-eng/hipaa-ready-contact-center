// Activity log vocabulary: one table turns every audit action the code writes
// into a plain sentence and a type, and a reader-facing entry with names read
// from person records. No raw detail, resource, phone, note or secret leaves.
import { roleLabel } from "./access.mjs";
import { permissionLabel, validateRoleName } from "./roles.mjs";
import { sql } from "./db.mjs";

export const ACTIVITY_TYPES = Object.freeze([
  "Sign-in",
  "People",
  "Settings",
  "Phone menu",
  "Recordings",
  "Listening",
  "Reports",
  "Calls",
]);

export const UNKNOWN_PERSON = "Unknown person";

const PERSON_TARGET_ACTIONS = new Set([
  "user.created",
  "user.create",
  "user.reset",
  "user.role_changed",
  "user.removed",
  "user.restored",
  "user.renamed",
]);

// Rows where the audit resource itself is the call id.
const CALL_RESOURCE_ACTIONS = new Set([
  "supervision.started",
  "supervision.mode_changed",
  "supervision.ended",
  "supervisor.monitor",
  "supervisor.whisper",
  "supervisor.barge",
  "supervisor.listen",
  "supervisor.coach",
  "supervisor.join",
  "supervisor.action_stopped",
  "conference.participant_added",
]);

// Rows whose resource is a recording id; the call id comes from the
// call_recordings table at read time.
const RECORDING_CALL_ACTIONS = new Set(["recording.playback", "recording.transcript"]);

function callToken(value) {
  const id = String(value ?? "").trim();
  return /^[A-Za-z][A-Za-z0-9]{0,15}_[A-Za-z0-9_-]{1,80}$/.test(id) ? id : null;
}

const MODE_WORDS = { listen: "listen", coach: "coach", join: "join" };
const START_WORDS = {
  listen: "Started listening to a call",
  coach: "Started coaching an agent",
  join: "Joined a call",
};
const GOING_WORDS = { listen: "listening", coach: "coaching", join: "joining" };
const PAST_WORDS = { listen: "Listened", coach: "Coached", join: "Joined" };
const REASON_WORDS = {
  left: "left",
  tab_closed: "closed the tab",
  relay_lost: "connection lost",
  call_ended: "call ended",
  no_staff: "no staff member",
  access_removed: "access removed",
  failed: "failed",
  ended: "ended",
};

function safeWord(raw) {
  const value = String(raw ?? "").trim().toLowerCase();
  return /^[a-z][a-z0-9_-]{0,20}$/.test(value) ? value : null;
}

function detailFields(detail) {
  const out = {};
  for (const part of String(detail ?? "").split(";")) {
    const index = part.indexOf("=");
    if (index <= 0) continue;
    out[part.slice(0, index).trim().toLowerCase()] = part.slice(index + 1).trim();
  }
  return out;
}

function durationWords(raw) {
  const text = String(raw ?? "").trim();
  if (!/^\d+$/.test(text)) return null;
  const total = Number(text);
  if (!Number.isSafeInteger(total)) return null;
  if (total < 60) return `${total} s`;
  const minutes = Math.floor(total / 60);
  const seconds = total % 60;
  return seconds ? `${minutes} min ${seconds} s` : `${minutes} min`;
}

function reasonWords(raw) {
  if (raw == null || String(raw).trim() === "") return null;
  const key = safeWord(raw);
  if (!key) return "unknown reason";
  return REASON_WORDS[key] ?? key.replace(/[_-]/g, " ");
}

function supervisionText(kind, entry) {
  const fields = detailFields(entry?.detail);
  if (kind === "started") {
    const mode = safeWord(fields.mode) ?? "unknown";
    if (START_WORDS[mode]) return START_WORDS[mode];
    return mode === "unknown"
      ? "Started supervising a call (unknown mode)"
      : `Started supervising a call (${mode} mode)`;
  }
  if (kind === "mode_changed") {
    const fromRaw = safeWord(fields.from);
    const toRaw = safeWord(fields.to);
    const from = GOING_WORDS[fromRaw] ?? fromRaw ?? "unknown";
    const to = GOING_WORDS[toRaw] ?? toRaw ?? "unknown";
    if (from === "unknown" && to === "unknown") return "Changed supervision mode";
    return `Changed supervision from ${from} to ${to}`;
  }
  const mode = safeWord(fields.mode) ?? "unknown";
  const past = PAST_WORDS[mode] ?? "Supervised";
  const length = durationWords(fields.seconds);
  const base = length ? `${past} for ${length}` : `${past} (time unknown)`;
  const reason = reasonWords(fields.reason);
  return reason ? `${base} (${reason})` : base;
}

export function describeSupervision(action, entry = {}) {
  const kind =
    action === "supervision.started"
      ? "started"
      : action === "supervision.mode_changed"
        ? "mode_changed"
        : "ended";
  return { type: "Listening", sentence: supervisionText(kind, entry) };
}

function parseJsonStringAt(text, index) {
  if (text[index] !== '"') return null;
  let escaped = false;
  for (let i = index + 1; i < text.length; i += 1) {
    const ch = text[i];
    if (escaped) {
      escaped = false;
      continue;
    }
    if (ch === "\\") {
      escaped = true;
      continue;
    }
    if (ch === '"') {
      const raw = text.slice(index, i + 1);
      try {
        const value = JSON.parse(raw);
        if (typeof value !== "string") return null;
        return { value, end: i + 1 };
      } catch {
        return null;
      }
    }
  }
  return null;
}

function readRoleToken(text, start, delimiters) {
  if (text[start] === '"') {
    const parsed = parseJsonStringAt(text, start);
    if (!parsed) return null;
    return { raw: parsed.value, quoted: true, end: parsed.end };
  }
  let best = -1;
  for (const delimiter of delimiters) {
    const index = text.indexOf(delimiter, start);
    if (index >= 0 && (best < 0 || index < best)) best = index;
  }
  if (best < 0) return null;
  const raw = text.slice(start, best);
  if (!raw) return null;
  return { raw, quoted: false, end: best };
}

function roleNameFromToken(token) {
  if (!token) return "";
  if (token.quoted) {
    const checked = validateRoleName(token.raw);
    return checked.ok ? checked.name : "";
  }
  const raw = String(token.raw ?? "").trim();
  if (!raw) return "";
  if (raw === "first admin") return roleLabel("admin");
  const legacy = roleLabel(raw);
  if (legacy) return legacy;
  if (/^[a-z][a-z0-9_]*$/.test(raw)) return "";
  const checked = validateRoleName(raw);
  return checked.ok ? checked.name : "";
}

function exactRoleToken(text) {
  const raw = String(text ?? "");
  if (!raw) return "";
  if (raw.startsWith('"')) {
    const parsed = parseJsonStringAt(raw, 0);
    if (!parsed || parsed.end !== raw.length) return "";
    return roleNameFromToken({ raw: parsed.value, quoted: true });
  }
  return roleNameFromToken({ raw, quoted: false });
}

function createdUserRole(detail) {
  const prefix = "Created ";
  if (!detail.startsWith(prefix)) return "";
  const split = detail.lastIndexOf(" user ");
  if (split <= prefix.length) return "";
  const username = detail.slice(split + " user ".length);
  if (!username || /\s/.test(username)) return "";
  return exactRoleToken(detail.slice(prefix.length, split));
}

function changedUserRoles(detail) {
  const empty = { from: "", to: "" };
  const prefix = "Changed role ";
  if (!detail.startsWith(prefix)) return empty;
  const body = detail.slice(prefix.length);
  let fromTok = null;
  let toTok = null;
  if (body.startsWith("from ")) {
    const from = readRoleToken(body, 5, [" to ", " for "]);
    if (from) {
      fromTok = from;
      if (body.startsWith(" to ", from.end)) {
        const to = readRoleToken(body, from.end + 4, [" for "]);
        if (to) toTok = to;
      }
    }
  } else {
    const toIndex = body.indexOf(" to ");
    if (toIndex >= 0) {
      const to = readRoleToken(body, toIndex + 4, [" for "]);
      if (to) toTok = to;
    }
  }
  return {
    from: roleNameFromToken(fromTok),
    to: roleNameFromToken(toTok),
  };
}

function restoredUserRole(detail) {
  if (!detail.startsWith("Restored ")) return "";
  const at = detail.indexOf(" as ", "Restored ".length);
  if (at < 0) return "";
  const username = detail.slice("Restored ".length, at);
  if (!username || /\s/.test(username)) return "";
  return exactRoleToken(detail.slice(at + 4));
}

function personNameIn(entry, names) {
  const id = String(entry?.resource ?? "").trim();
  const found = id && names && typeof names.get === "function" ? names.get(id) : "";
  return String(found ?? "").trim() || UNKNOWN_PERSON;
}

function cleanActivityName(value, max = 80) {
  if (typeof value !== "string") return "";
  const name = value.trim();
  if (!name) return "";
  if ([...name].length > max) return "";
  if (/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(name)) return "";
  if (typeof name.isWellFormed === "function" && !name.isWellFormed()) return "";
  return name;
}

function renamedUser(detail) {
  const prefix = "Renamed ";
  if (!detail.startsWith(prefix)) return null;
  let pos = prefix.length;
  const oldName = parseJsonStringAt(detail, pos);
  if (!oldName) return null;
  pos = oldName.end;
  if (!detail.startsWith(" to ", pos)) return null;
  pos += " to ".length;
  const newName = parseJsonStringAt(detail, pos);
  if (!newName) return null;
  pos = newName.end;
  const userMarker = "; username ";
  if (!detail.startsWith(userMarker, pos)) return null;
  pos += userMarker.length;
  const oldUser = parseJsonStringAt(detail, pos);
  if (!oldUser) return null;
  pos = oldUser.end;
  if (!detail.startsWith(" to ", pos)) return null;
  pos += " to ".length;
  const newUser = parseJsonStringAt(detail, pos);
  if (!newUser || newUser.end !== detail.length) return null;
  const oldDisplay = cleanActivityName(oldName.value);
  const newDisplay = cleanActivityName(newName.value);
  if (!oldDisplay || !newDisplay) return null;
  const oldUsername = String(oldUser.value ?? "");
  const newUsername = String(newUser.value ?? "");
  if (!/^[a-z0-9._-]{2,40}$/.test(oldUsername)) return null;
  if (!/^[a-z0-9._-]{2,40}$/.test(newUsername)) return null;
  return { oldDisplay, newDisplay, oldUsername, newUsername };
}

function legacyRenamedUser(detail) {
  const prefix = "Renamed ";
  if (!detail.startsWith(prefix)) return null;
  const match = /^([a-z0-9._-]{2,40}) to ([a-z0-9._-]{2,40})$/.exec(detail.slice(prefix.length));
  if (!match) return null;
  return { oldUsername: match[1], newUsername: match[2] };
}

function renamedSentence(entry, names) {
  const detail = String(entry?.detail ?? "");
  const parsed = renamedUser(detail);
  if (parsed) {
    const nameChanged = parsed.oldDisplay !== parsed.newDisplay;
    const userChanged = parsed.oldUsername !== parsed.newUsername;
    if (nameChanged && userChanged) {
      return `Changed ${parsed.oldDisplay}'s name to ${parsed.newDisplay} and username from ${parsed.oldUsername} to ${parsed.newUsername}`;
    }
    if (nameChanged) return `Changed ${parsed.oldDisplay}'s name to ${parsed.newDisplay}`;
    if (userChanged) {
      return `Changed ${parsed.newDisplay}'s username from ${parsed.oldUsername} to ${parsed.newUsername}`;
    }
    return `Changed ${parsed.newDisplay}'s name`;
  }
  const legacy = legacyRenamedUser(detail);
  const name = personNameIn(entry, names);
  if (legacy) {
    if (legacy.oldUsername !== legacy.newUsername) {
      return `Changed ${name}'s username from ${legacy.oldUsername} to ${legacy.newUsername}`;
    }
    return `Changed ${name}'s name`;
  }
  return name === UNKNOWN_PERSON ? "Changed a person's name" : `Changed ${name}'s name`;
}

function readQuotedNameList(detail, start) {
  let pos = start;
  const names = [];
  while (pos < detail.length) {
    const parsed = parseJsonStringAt(detail, pos);
    if (!parsed) return null;
    const name = cleanActivityName(parsed.value);
    if (!name) return null;
    names.push(name);
    pos = parsed.end;
    if (detail.startsWith(", ", pos)) {
      pos += 2;
      continue;
    }
    break;
  }
  return names.length ? { names, end: pos } : null;
}

function changedLines(detail) {
  const prefix = "Changed ";
  if (!detail.startsWith(prefix)) return null;
  let pos = prefix.length;
  const person = parseJsonStringAt(detail, pos);
  if (!person) return null;
  const displayName = cleanActivityName(person.value);
  if (!displayName) return null;
  pos = person.end;
  const marker = "'s lines: ";
  if (!detail.startsWith(marker, pos)) return null;
  pos += marker.length;
  const added = [];
  const removed = [];
  if (detail.startsWith("added ", pos)) {
    const first = readQuotedNameList(detail, pos + "added ".length);
    if (!first) return null;
    added.push(...first.names);
    pos = first.end;
    if (pos < detail.length) {
      const split = "; removed ";
      if (!detail.startsWith(split, pos)) return null;
      const second = readQuotedNameList(detail, pos + split.length);
      if (!second || second.end !== detail.length) return null;
      removed.push(...second.names);
    }
  } else if (detail.startsWith("removed ", pos)) {
    const list = readQuotedNameList(detail, pos + "removed ".length);
    if (!list || list.end !== detail.length) return null;
    removed.push(...list.names);
  } else {
    return null;
  }
  if (!added.length && !removed.length) return null;
  return { displayName, added, removed };
}

function changedLinesSentence(entry) {
  const parsed = changedLines(String(entry?.detail ?? ""));
  if (!parsed) return "Changed who answers which line";
  const parts = [];
  if (parsed.added.length) parts.push(`added ${parsed.added.join(", ")}`);
  if (parsed.removed.length) parts.push(`removed ${parsed.removed.join(", ")}`);
  return `Changed ${parsed.displayName}'s lines: ${parts.join("; ")}`;
}

function roleWithArticle(role) {
  return `${/^[aeiou]/i.test(role) ? "an" : "a"} ${role}`;
}

function personSentence(action, entry, names) {
  const name = personNameIn(entry, names);
  const detail = String(entry?.detail ?? "");
  if (action === "user.created" || action === "user.create") {
    const role = createdUserRole(detail);
    return role ? `Added ${name} as ${roleWithArticle(role)}` : `Added ${name}`;
  }
  if (action === "user.reset") return `Reset ${name}'s password`;
  if (action === "user.role_changed") {
    const { from, to } = changedUserRoles(detail);
    if (from && to) return `Changed ${name}'s role from ${from} to ${to}`;
    if (to) return `Changed ${name}'s role to ${to}`;
    if (from) return `Changed ${name}'s role from ${from}`;
    return `Changed ${name}'s role`;
  }
  if (action === "user.removed") return `Removed ${name}`;
  if (action === "user.renamed") return renamedSentence(entry, names);
  if (action === "user.restored") {
    const role = restoredUserRole(detail);
    return role ? `Let ${name} back in as ${roleWithArticle(role)}` : `Let ${name} back in`;
  }
  return null;
}

function personRow(action) {
  return {
    type: "People",
    sentence: (entry, context) => personSentence(action, entry, context?.names),
  };
}

const PERMISSION_CODE_RE = /^[a-z][a-z0-9_]*:[a-z][a-z0-9_]*$/;

function permissionWords(text) {
  const raw = String(text ?? "").trim();
  if (raw === "none") return "none";
  if (!raw) return null;
  const tokens = raw.split(",").map((part) => part.trim());
  const labels = [];
  for (const token of tokens) {
    if (!PERMISSION_CODE_RE.test(token)) return null;
    const label = permissionLabel(token);
    if (!labels.includes(label)) labels.push(label);
  }
  return labels.join(", ");
}

function permissionDiffText(text) {
  const match = /^added: (.*); removed: (.*)$/.exec(String(text ?? ""));
  if (!match) return null;
  const added = permissionWords(match[1]);
  const removed = permissionWords(match[2]);
  if (!added || !removed) return null;
  const parts = [];
  if (added !== "none") parts.push(`added ${added}`);
  if (removed !== "none") parts.push(`removed ${removed}`);
  return parts.join("; ");
}

function roleSentence(kind, entry) {
  const detail = String(entry?.detail ?? "");
  if (kind === "created") {
    const prefix = "Created role ";
    if (!detail.startsWith(prefix)) return "Created a role";
    const match = /^(.+) with (\d{1,4}) (permissions?)$/.exec(detail.slice(prefix.length));
    if (!match) return "Created a role";
    const name = exactRoleToken(match[1]);
    if (!name) return "Created a role";
    const count = Number(match[2]);
    return `Created role ${name} with ${count} ${count === 1 ? "permission" : "permissions"}`;
  }
  if (kind === "changed") {
    const prefix = "Changed role ";
    if (!detail.startsWith(prefix)) return "Changed a role";
    let pos = prefix.length;
    const nameTok = readRoleToken(detail, pos, [": "]);
    if (!nameTok) return "Changed a role";
    pos = nameTok.end;
    if (!detail.startsWith(": ", pos)) return "Changed a role";
    pos += 2;
    const name = roleNameFromToken(nameTok);
    if (!name) return "Changed a role";
    let oldName = "";
    if (detail.startsWith("renamed from ", pos)) {
      pos += "renamed from ".length;
      const oldTok = readRoleToken(detail, pos, [" to "]);
      if (!oldTok) return "Changed a role";
      pos = oldTok.end;
      if (!detail.startsWith(" to ", pos)) return "Changed a role";
      pos += 4;
      const newTok = readRoleToken(detail, pos, ["; "]);
      if (!newTok) return "Changed a role";
      pos = newTok.end;
      if (!detail.startsWith("; ", pos)) return "Changed a role";
      pos += 2;
      oldName = roleNameFromToken(oldTok);
      const newName = roleNameFromToken(newTok);
      if (!oldName || !newName) return "Changed a role";
    }
    const diff = permissionDiffText(detail.slice(pos));
    if (diff === null) return "Changed a role";
    const base = oldName
      ? `Changed role ${name} (renamed from ${oldName})`
      : `Changed role ${name}`;
    return diff ? `${base}: ${diff}` : base;
  }
  if (kind === "deleted") {
    const prefix = "Deleted role ";
    if (!detail.startsWith(prefix)) return "Deleted a role";
    const name = exactRoleToken(detail.slice(prefix.length));
    return name ? `Deleted role ${name}` : "Deleted a role";
  }
  if (kind === "put_back") {
    const prefix = "Put back role ";
    const fallback = "Put back a role to its starting permissions";
    if (!detail.startsWith(prefix)) return fallback;
    const nameTok = readRoleToken(detail, prefix.length, [" to the starting set: "]);
    if (!nameTok) return fallback;
    const delimiter = " to the starting set: ";
    if (!detail.startsWith(delimiter, nameTok.end)) return fallback;
    const name = roleNameFromToken(nameTok);
    const diff = permissionDiffText(detail.slice(nameTok.end + delimiter.length));
    if (!name || diff === null) return fallback;
    return diff
      ? `Put back role ${name} to the starting set: ${diff}`
      : `Put back role ${name} to the starting set`;
  }
  return "Changed a role";
}

function roleRow(kind) {
  return {
    type: "People",
    sentence: (entry) => roleSentence(kind, entry),
  };
}

const CALL_BASE = [
  ["outbound", "Started an outbound call"],
  ["simulated_inbound", "Started a practice call"],
  ["answer", "Answered a call"],
  ["accept", "Accepted a call"],
  ["reject", "Rejected a call"],
  ["decline", "Declined a call"],
  ["hold", "Put a call on hold"],
  ["unhold", "Resumed a call"],
  ["mute", "Muted a call"],
  ["unmute", "Unmuted a call"],
  ["dtmf", "Sent keypad tones"],
  ["hangup", "Hung up a call"],
  ["dispose", "Finished wrap-up"],
  ["start", "Started a transfer"],
  ["bringIn", "Brought someone into a transfer"],
  ["bringEveryoneIn", "Brought everyone into the call"],
  ["cancel", "Cancelled a transfer"],
  ["sendNow", "Completed a transfer"],
  ["goBack", "Went back to the caller"],
  ["back", "Went back to the caller"],
  ["take", "Took a transferred call"],
  ["leave", "Left a transfer"],
  ["hangUp", "Hung up a transfer"],
  ["saveOutcome", "Saved a transfer outcome"],
  ["control", "Changed a call"],
  ["press_unanswered", "Pressed call without an answer"],
  ["draft_saved", "Saved call notes"],
  ["draft_deleted", "Deleted a call notes draft"],
  ["note", "Added a call note"],
];

const CALL_ROWS = Object.fromEntries(
  CALL_BASE.flatMap(([name, sentence]) => [
    [`call.${name}`, { type: "Calls", sentence }],
    [`call.${name}_refused`, { type: "Calls", sentence: `Tried to act on a call but access was refused` }],
    [`call.${name}_failed`, { type: "Calls", sentence: `Tried to act on a call but it failed` }],
  ]),
);

const CALLBACK_ROWS = Object.fromEntries(
  [
    ["create", "Created a callback"],
    ["start", "Started a callback"],
    ["claim", "Took a callback"],
    ["decline", "Declined a callback"],
    ["reopen", "Reopened a callback"],
    ["retry", "Retried a callback"],
    ["cancel", "Cancelled a callback"],
    ["close", "Closed a callback"],
  ].map(([name, sentence]) => [`callback.${name}`, { type: "Calls", sentence }]),
);

export const ACTIVITY_TABLE = Object.freeze({
  "auth.login": { type: "Sign-in", sentence: "Signed in" },
  "auth.login_failed": { type: "Sign-in", sentence: "Failed sign-in" },
  "auth.logout": { type: "Sign-in", sentence: "Signed out" },
  "auth.locked": { type: "Sign-in", sentence: "Locked out after too many wrong passwords" },

  "user.created": personRow("user.created"),
  "user.create": personRow("user.create"),
  "user.enabled": { type: "People", sentence: "Let a person back in" },
  "user.disabled": { type: "People", sentence: "Turned off a person's access" },
  "user.active_changed": { type: "People", sentence: "Changed a person's access" },
  "user.password_changed": { type: "People", sentence: "Changed a password" },
  "user.reset": personRow("user.reset"),
  "user.role_changed": personRow("user.role_changed"),
  "user.removed": personRow("user.removed"),
  "user.restored": personRow("user.restored"),
  "user.renamed": {
    type: "People",
    sentence: (entry, context) => renamedSentence(entry, context?.names),
  },
  "lines.staff_changed": { type: "People", sentence: (entry) => changedLinesSentence(entry) },
  "role.created": roleRow("created"),
  "role.changed": roleRow("changed"),
  "role.deleted": roleRow("deleted"),
  "role.put_back": roleRow("put_back"),
  "access.removed_from_call": { type: "People", sentence: "Removed a person from a call" },

  "settings.saved": { type: "Settings", sentence: "Changed settings" },
  "lines.save_settings": { type: "Settings", sentence: "Changed lines" },
  "routing.updated": { type: "Settings", sentence: "Changed routing" },
  "branding.updated": { type: "Settings", sentence: "Changed branding" },
  "agent.status_updated": { type: "Settings", sentence: "Changed a person's status" },
  "agent.endpoint_updated": { type: "Settings", sentence: "Changed a person's phone" },
  "onboarding.step_completed": { type: "Settings", sentence: "Completed an onboarding step" },
  "onboarding.step_reopened": { type: "Settings", sentence: "Reopened an onboarding step" },
  "test_run.started": { type: "Settings", sentence: "Started a test run" },
  "test_run.stopped": { type: "Settings", sentence: "Stopped a test run" },
  "ai.assistant_created": { type: "Settings", sentence: "Added an AI assistant" },
  "ai.assistant_updated": { type: "Settings", sentence: "Changed an AI assistant" },
  "ai.context_updated": { type: "Settings", sentence: "Updated AI call context" },
  "inbox.assigned": { type: "Settings", sentence: "Assigned a message" },
  "inbox.priority_changed": { type: "Settings", sentence: "Changed message priority" },
  "inbox.marked_read": { type: "Settings", sentence: "Marked a message read" },
  "inbox.reply_sent": { type: "Settings", sentence: "Replied to a message" },
  "inbox.replied": { type: "Settings", sentence: "Replied to a message" },
  "channel.thread_created": { type: "Settings", sentence: "Started a message thread" },
  "channel.thread_closed": { type: "Settings", sentence: "Closed a message thread" },
  "channel.message": { type: "Settings", sentence: "Sent a message" },
  "channel.reply_recorded": { type: "Settings", sentence: "Sent a message" },
  "channel.message_received": { type: "Settings", sentence: "Received a message" },

  "ivr.draft_created": { type: "Phone menu", sentence: "Created a phone menu draft" },
  "ivr.draft_saved": { type: "Phone menu", sentence: "Saved a phone menu draft" },
  "ivr.published": { type: "Phone menu", sentence: "Published the phone menu" },
  "ivr.rolled_back": { type: "Phone menu", sentence: "Put back an earlier phone menu version" },
  "menu.save_draft": { type: "Phone menu", sentence: "Saved a phone menu draft" },
  "menu.discard_draft": { type: "Phone menu", sentence: "Discarded a phone menu draft" },
  "menu.publish": { type: "Phone menu", sentence: "Published the phone menu" },
  "menu.put_back": { type: "Phone menu", sentence: "Put back an earlier phone menu version" },

  "recording.start": { type: "Recordings", sentence: "Started a recording" },
  "recording.started": { type: "Recordings", sentence: "Started a recording" },
  "recording.pause": { type: "Recordings", sentence: "Paused a recording" },
  "recording.paused": { type: "Recordings", sentence: "Paused a recording" },
  "recording.resume": { type: "Recordings", sentence: "Resumed a recording" },
  "recording.resumed": { type: "Recordings", sentence: "Resumed a recording" },
  "recording.stop": { type: "Recordings", sentence: "Stopped a recording" },
  "recording.stopped": { type: "Recordings", sentence: "Stopped a recording" },
  "recording.delete": { type: "Recordings", sentence: "Deleted a recording" },
  "recording.deleted": { type: "Recordings", sentence: "Deleted a recording" },
  "recording.delete_failed": { type: "Recordings", sentence: "Tried to delete a recording but it failed" },
  "recording.settings": { type: "Recordings", sentence: "Changed recording settings" },
  "recording.playback": { type: "Recordings", sentence: "Played a recording" },
  "recording.transcript": { type: "Recordings", sentence: "Read a recording transcript" },

  "supervisor.monitor": { type: "Listening", sentence: "Listened to a call" },
  "supervisor.whisper": { type: "Listening", sentence: "Coached an agent" },
  "supervisor.barge": { type: "Listening", sentence: "Joined a call" },
  "supervisor.listen": { type: "Listening", sentence: "Listened to a call" },
  "supervisor.coach": { type: "Listening", sentence: "Coached an agent" },
  "supervisor.join": { type: "Listening", sentence: "Joined a call" },
  "supervisor.action_stopped": { type: "Listening", sentence: "Stopped supervising a call" },
  "conference.participant_added": { type: "Listening", sentence: "Added someone to a conference call" },
  "supervision.started": {
    type: "Listening",
    sentence: (entry) => describeSupervision("supervision.started", entry).sentence,
  },
  "supervision.mode_changed": {
    type: "Listening",
    sentence: (entry) => describeSupervision("supervision.mode_changed", entry).sentence,
  },
  "supervision.ended": {
    type: "Listening",
    sentence: (entry) => describeSupervision("supervision.ended", entry).sentence,
  },

  "reports.viewed": { type: "Reports", sentence: "Viewed a report" },
  "reports.exported": { type: "Reports", sentence: "Exported a report" },

  "customer.profile_viewed": { type: "Calls", sentence: "Viewed a customer profile" },
  "ai.session_started": { type: "Calls", sentence: "Started an AI call session" },
  "ai.handoff_requested": { type: "Calls", sentence: "Asked for a handoff to a person" },
  "ai.handed_off": { type: "Calls", sentence: "Handed off to a person" },
  "ai.session_ended": { type: "Calls", sentence: "Ended an AI call session" },
  ...CALL_ROWS,
  ...CALLBACK_ROWS,
});

export function activityFor(action, entry = {}, context = {}) {
  const key = String(action ?? "");
  const row = Object.hasOwn(ACTIVITY_TABLE, key) ? ACTIVITY_TABLE[key] : null;
  if (!row) return { type: null, sentence: key };
  const sentence =
    typeof row.sentence === "function" ? row.sentence(entry, context) : row.sentence;
  return { type: row.type, sentence };
}

export function actionsForType(type) {
  if (!type) return null;
  const wanted = String(type);
  if (!ACTIVITY_TYPES.includes(wanted)) return [];
  return Object.keys(ACTIVITY_TABLE).filter((action) => ACTIVITY_TABLE[action].type === wanted);
}

// Person names come from one Center question with the audit permission, so
// the hosted Center's own storage answers; removed people keep their name.
// Errors are passed to the caller instead of being hidden here.
export async function personNamesFor(ids, { ask, access = {} } = {}) {
  const wanted = [...new Set((ids ?? []).map(String).filter(Boolean))];
  const names = new Map();
  if (wanted.length === 0) return names;
  if (typeof ask !== "function") {
    throw new TypeError("personNamesFor needs the Center question bridge");
  }
  const answer = await ask("personNames", { ...access, ids: wanted });
  for (const item of Array.isArray(answer) ? answer : []) {
    const id = String(item?.id ?? "").trim();
    const name = String(item?.name ?? "").trim();
    if (id && name) names.set(id, name);
  }
  return names;
}

// Filter choices for the activity screen: every person with an entry.
export async function listAuditPersonIds({ execute = sql } = {}) {
  const rows = await execute(
    "select distinct user_id from audit_log where user_id is not null and user_id <> '' order by user_id",
  );
  return rows.map((row) => String(row.user_id));
}

export function personRecordIdsFor(rows) {
  const ids = [];
  for (const row of rows ?? []) {
    if (row?.user_id) ids.push(String(row.user_id));
    const action = String(row?.action ?? "");
    if (PERSON_TARGET_ACTIONS.has(action) && row?.resource) {
      ids.push(String(row.resource));
    }
  }
  return [...new Set(ids.filter(Boolean))];
}

export function personChoices(ids, names = new Map()) {
  return [...new Set((ids ?? []).map(String).filter(Boolean))]
    .map((id) => ({ id, name: names.get(id) || UNKNOWN_PERSON }))
    .sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
}

export function recordingIdsFor(rows) {
  const ids = [];
  for (const row of rows ?? []) {
    if (RECORDING_CALL_ACTIONS.has(String(row?.action ?? "")) && row?.resource) {
      ids.push(String(row.resource));
    }
  }
  return [...new Set(ids.filter(Boolean))];
}

export async function recordingCallIdsFor(ids, { execute = sql } = {}) {
  const wanted = [...new Set((ids ?? []).map(String).filter(Boolean))];
  const calls = new Map();
  if (wanted.length === 0) return calls;
  const marks = wanted.map(() => "?").join(", ");
  const rows = await execute(
    `select id, call_id from call_recordings where id in (${marks})`,
    wanted,
  );
  for (const row of rows ?? []) {
    if (row?.id && row?.call_id) calls.set(String(row.id), String(row.call_id));
  }
  return calls;
}

function callIdFor(row, action, recordingCalls) {
  if (CALL_RESOURCE_ACTIONS.has(action)) return callToken(row?.resource);
  if (RECORDING_CALL_ACTIONS.has(action)) {
    const recordingId = String(row?.resource ?? "").trim();
    return recordingId ? callToken(recordingCalls?.get?.(recordingId)) : null;
  }
  return null;
}

export function shapeAuditEntry(row, names = new Map(), recordingCalls = new Map()) {
  const action = String(row.action ?? "");
  const outcome = activityFor(action, row, { names });
  const personId = row.user_id ?? null;
  return {
    id: row.id,
    at: row.created_at,
    personId,
    personName: personId ? names.get(String(personId)) || UNKNOWN_PERSON : null,
    action,
    type: outcome.type,
    sentence: outcome.sentence,
    callId: callIdFor(row, action, recordingCalls),
  };
}
