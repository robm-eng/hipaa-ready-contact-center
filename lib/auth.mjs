// Real users, roles, sessions, login throttling and audit logging (D13).
// Legacy shared-password operator sessions are still accepted by the gate and
// map to the admin role; real users in the users table get server-enforced
// roles and a revocable session stored in auth_sessions.
import crypto from "node:crypto";
import { sql } from "./db.mjs";
import { newId } from "./ids.mjs";
import { redactText } from "./redact.mjs";
import { PASSWORD_MIN } from "./access.mjs";
import {
  OPERATOR_COOKIE,
  createUserSessionToken,
  verifyUserSessionToken,
  parseCookieHeader,
  operatorPassword,
  verifySessionToken,
} from "./operator-gate.mjs";

export { roleCan } from "./access.mjs";

export const ROLES = ["agent", "supervisor", "admin"];
export const USER_SESSION_TTL_SECONDS = 8 * 60 * 60;
export const LOGIN_MAX_FAILURES = 5;
export const LOGIN_WINDOW_SECONDS = 15 * 60;
export const LOGIN_LOCK_SECONDS = 15 * 60;
export const PASSWORD_MIN_LENGTH = PASSWORD_MIN;

export function normalizeUsername(value) {
  return String(value ?? "").trim().toLowerCase();
}

export function hashPassword(password, salt = crypto.randomBytes(16).toString("hex")) {
  if (typeof password !== "string" || password.length === 0) {
    throw Object.assign(new Error("Password is required"), { status: 400 });
  }
  const hash = crypto.scryptSync(password, salt, 32).toString("hex");
  return { hash, salt };
}

export function verifyPasswordHash(password, salt, expectedHash) {
  if (typeof password !== "string" || !salt || !expectedHash) return false;
  const candidate = crypto.scryptSync(password, salt, 32);
  const expected = Buffer.from(String(expectedHash), "hex");
  if (candidate.length !== expected.length) return false;
  return crypto.timingSafeEqual(candidate, expected);
}

// Page-function helpers for the login/People flows. Center only receives the
// resulting hash and salt, never a plain password.
export function hashNewPassword(password) {
  if (typeof password !== "string" || password.length < PASSWORD_MIN) {
    throw Object.assign(
      new Error(`Password must be at least ${PASSWORD_MIN} characters.`),
      { status: 400 },
    );
  }
  return hashPassword(password);
}

export function verifyCredential(record, password) {
  if (!record || !record.hash || !record.salt) {
    // Timing-safe dummy work when there is no usable record.
    crypto.scryptSync(String(password ?? ""), "aie-dummy-salt", 32);
    return false;
  }
  // Removed/inactive people still run the real check so a wrong password is
  // answered like any other wrong password and Center can refuse a correct
  // one after verification.
  return verifyPasswordHash(password, record.salt, record.hash);
}

function userFromRow(row) {
  if (!row) return null;
  return {
    id: row.id,
    username: row.username,
    displayName: row.display_name,
    name: row.display_name,
    role: row.role,
    agentId: row.agent_id ?? null,
    active: Boolean(Number(row.active ?? 1)),
    createdAt: row.created_at,
  };
}

export async function findUserByUsername(username) {
  const rows = await sql("select * from users where username = $1", [normalizeUsername(username)]);
  return rows[0] ?? null;
}

export async function getUser(userId) {
  const rows = await sql("select * from users where id = $1", [userId]);
  return userFromRow(rows[0]);
}

export async function listUsers() {
  const rows = await sql("select * from users order by created_at asc, username asc");
  return rows.map(userFromRow);
}

function validateUserInput(input, { requirePassword = true } = {}) {
  const username = normalizeUsername(input.username);
  if (!/^[a-z0-9._-]{2,40}$/.test(username)) {
    throw Object.assign(new Error("Username must be 2-40 lowercase letters, numbers, dots, dashes, or underscores."), { status: 400 });
  }
  const role = String(input.role ?? "agent").trim().toLowerCase();
  if (!ROLES.includes(role)) {
    throw Object.assign(new Error("Role must be agent, supervisor, or admin."), { status: 400 });
  }
  const agentId = input.agentId ? String(input.agentId).trim() : null;
  if (role === "agent" && !agentId) {
    throw Object.assign(new Error("Agent users need an agentId."), { status: 400 });
  }
  const password = input.password;
  if (requirePassword) {
    if (typeof password !== "string" || password.length < PASSWORD_MIN_LENGTH) {
      throw Object.assign(new Error(`Password must be at least ${PASSWORD_MIN_LENGTH} characters.`), { status: 400 });
    }
  }
  const displayName = String(input.displayName ?? input.display_name ?? input.name ?? username).trim() || username;
  return { username, role, agentId, password, displayName };
}

export async function createUser(input, actor = null) {
  const parsed = validateUserInput(input);
  const existing = await findUserByUsername(parsed.username);
  if (existing) throw Object.assign(new Error("Username already exists"), { status: 409 });
  const { hash, salt } = hashPassword(parsed.password);
  const id = newId("user");
  const now = new Date().toISOString();
  await sql(
    `insert into users (id, username, display_name, role, agent_id, password_hash, password_salt, active, created_at, updated_at)
     values ($1, $2, $3, $4, $5, $6, $7, 1, $8, $8)`,
    [id, parsed.username, parsed.displayName, parsed.role, parsed.agentId, hash, salt, now],
  );
  await writeAudit({
    userId: actor?.id ?? "system",
    role: actor?.role ?? "system",
    action: "user.created",
    resource: id,
    detail: `Created ${parsed.role} user ${parsed.username}`,
  });
  return { id, username: parsed.username, displayName: parsed.displayName, role: parsed.role, agentId: parsed.agentId, active: true };
}

export async function setUserActive(userId, active, actor = null) {
  const now = new Date().toISOString();
  await sql("update users set active = $2, updated_at = $3 where id = $1", [userId, active ? 1 : 0, now]);
  if (!active) await revokeUserSessions(userId);
  await writeAudit({
    userId: actor?.id ?? "system",
    role: actor?.role ?? "system",
    action: active ? "user.enabled" : "user.disabled",
    resource: userId,
    detail: active ? "Enabled user" : "Disabled user and revoked sessions",
  });
  return getUser(userId);
}

export async function setUserPassword(userId, password, actor = null) {
  if (typeof password !== "string" || password.length < PASSWORD_MIN_LENGTH) {
    throw Object.assign(new Error(`Password must be at least ${PASSWORD_MIN_LENGTH} characters.`), { status: 400 });
  }
  const { hash, salt } = hashPassword(password);
  await sql("update users set password_hash = $2, password_salt = $3, updated_at = $4 where id = $1", [
    userId,
    hash,
    salt,
    new Date().toISOString(),
  ]);
  await revokeUserSessions(userId);
  await writeAudit({
    userId: actor?.id ?? "system",
    role: actor?.role ?? "system",
    action: "user.password_changed",
    resource: userId,
    detail: "Password changed; existing sessions revoked",
  });
  return true;
}

export async function authenticateUser(username, password) {
  const row = await findUserByUsername(username);
  if (!row) {
    // Hash a dummy value so timing does not reveal whether the username exists.
    crypto.scryptSync(String(password ?? ""), "aie-dummy-salt", 32);
    return null;
  }
  if (!Number(row.active ?? 1)) return null;
  if (!verifyPasswordHash(password, row.password_salt, row.password_hash)) return null;
  return userFromRow(row);
}

function knownLoginIp(value) {
  const raw = String(value ?? "").trim();
  if (!raw || raw === "unknown" || raw === "local") return null;
  return raw;
}

export async function checkLoginThrottle(username, ip, now = Date.now()) {
  const windowStart = new Date(now - LOGIN_WINDOW_SECONDS * 1000).toISOString();
  const targetIp = knownLoginIp(ip);
  const rows = targetIp
    ? await sql(
        `select attempted_at from login_attempts
         where success = 0 and attempted_at > $1 and (username = $2 or ip = $3)
         order by attempted_at desc`,
        [windowStart, normalizeUsername(username), targetIp],
      )
    : await sql(
        `select attempted_at from login_attempts
         where success = 0 and attempted_at > $1 and username = $2
         order by attempted_at desc`,
        [windowStart, normalizeUsername(username)],
      );
  if (rows.length < LOGIN_MAX_FAILURES) return { locked: false, failures: rows.length };
  const last = Date.parse(rows[0]?.attempted_at ?? "");
  const unlockAt = (Number.isFinite(last) ? last : now) + LOGIN_LOCK_SECONDS * 1000;
  if (unlockAt <= now) return { locked: false, failures: rows.length };
  return {
    locked: true,
    failures: rows.length,
    retryAfterSeconds: Math.ceil((unlockAt - now) / 1000),
  };
}

export async function recordLoginAttempt({ username, ip, success }, now = Date.now()) {
  await sql(
    "insert into login_attempts (username, ip, success, attempted_at) values ($1, $2, $3, $4)",
    [
      normalizeUsername(username) || null,
      knownLoginIp(ip) ?? "unknown",
      success ? 1 : 0,
      new Date(now).toISOString(),
    ],
  );
}

export async function clearFailedLogins(username) {
  // A successful login starts a fresh throttle window for this username only;
  // other usernames' fail rows and address counts stay.
  await sql("delete from login_attempts where success = 0 and username = $1", [
    normalizeUsername(username),
  ]);
}

export async function createUserSession(user, { now = Date.now(), env = process.env } = {}) {
  const sessionId = newId("sess");
  const expiresAtMs = now + USER_SESSION_TTL_SECONDS * 1000;
  const expiresAt = new Date(expiresAtMs).toISOString();
  await sql(
    `insert into auth_sessions (id, user_id, role, agent_id, created_at, expires_at, revoked_at)
     values ($1, $2, $3, $4, $5, $6, null)`,
    [sessionId, user.id, user.role, user.agentId ?? null, new Date(now).toISOString(), expiresAt],
  );
  const token = createUserSessionToken({ sessionId, expiresAtMs }, env);
  return { sessionId, token, expiresAt, maxAge: USER_SESSION_TTL_SECONDS };
}

export async function resolveUserSession(token, { now = Date.now(), env = process.env } = {}) {
  const verified = verifyUserSessionToken(token, env, now);
  if (!verified.ok) return { ok: false, reason: verified.reason };
  const rows = await sql(
    `select s.id as session_id, s.user_id, s.role as session_role, s.agent_id as session_agent_id,
            s.expires_at as session_expires_at, s.revoked_at,
            u.username, u.display_name, u.role as user_role, u.agent_id as user_agent_id, u.active
     from auth_sessions s
     left join users u on u.id = s.user_id
     where s.id = $1`,
    [verified.sessionId],
  );
  const row = rows[0];
  if (!row) return { ok: false, reason: "session_unknown" };
  if (row.revoked_at) return { ok: false, reason: "session_revoked" };
  const expires = Date.parse(row.session_expires_at);
  if (!Number.isFinite(expires) || expires <= now) return { ok: false, reason: "expired" };
  if (!row.user_id || !Number(row.active ?? 0)) return { ok: false, reason: "user_inactive" };
  return {
    ok: true,
    identity: {
      id: row.user_id,
      userId: row.user_id,
      username: row.username,
      name: row.display_name || row.username,
      kind: "user",
      role: row.user_role || row.session_role,
      agentId: row.user_agent_id ?? row.session_agent_id ?? null,
      sessionId: row.session_id,
    },
  };
}

const userSessionCache = new Map();
export const USER_SESSION_CACHE_MS = 30000;

// Successful session lookups are cached briefly in memory so an open staff
// page polling /api/state does not send a session query on every request and a
// live call action does not wait behind one. Revoking a session clears it.
export async function resolveUserSessionCached(token, { now = Date.now(), env = process.env } = {}) {
  const verified = verifyUserSessionToken(token, env, now);
  if (!verified.ok) return { ok: false, reason: verified.reason };
  const cached = userSessionCache.get(verified.sessionId);
  if (cached && cached.cacheUntil > now) {
    return { ok: true, identity: { ...cached.identity } };
  }
  const resolved = await resolveUserSession(token, { now, env });
  if (resolved.ok) {
    userSessionCache.set(verified.sessionId, {
      identity: { ...resolved.identity },
      cacheUntil: now + USER_SESSION_CACHE_MS,
    });
  } else {
    userSessionCache.delete(verified.sessionId);
  }
  return resolved;
}

export function clearUserSessionCache() {
  userSessionCache.clear();
}

export async function revokeSession(sessionId) {
  if (!sessionId) return false;
  await sql("update auth_sessions set revoked_at = $2 where id = $1 and revoked_at is null", [
    sessionId,
    new Date().toISOString(),
  ]);
  userSessionCache.delete(sessionId);
  return true;
}

export async function revokeUserSessions(userId) {
  await sql("update auth_sessions set revoked_at = $2 where user_id = $1 and revoked_at is null", [
    userId,
    new Date().toISOString(),
  ]);
  for (const [sessionId, entry] of userSessionCache) {
    if (entry?.identity?.userId === userId) userSessionCache.delete(sessionId);
  }
  return true;
}

// Audit row as a statement so it can ride the write lane with the action it
// records (or with other waiting writes) in one batch trip.
export function auditStatement({ userId = null, role = null, action, resource = null, detail = null, ip = null }) {
  if (!action) return null;
  const safeDetail = detail == null ? null : redactText(String(detail)).slice(0, 500);
  const safeResource = resource == null ? null : redactText(String(resource)).slice(0, 200);
  const params = [
    userId,
    role,
    String(action).slice(0, 80),
    safeResource,
    safeDetail,
    ip ? String(ip).slice(0, 80) : null,
    new Date().toISOString(),
  ];
  const columns = "insert into audit_log (user_id, role, action, resource, detail, ip, created_at)";
  return {
    sql: `${columns}
     values ($1, $2, $3, $4, $5, $6, $7)`,
    // Inside a version-guarded state save the row only commits when the save
    // wins the version check, so a conflict retry writes it exactly once.
    guardedSql: `${columns}
     select $1, $2, $3, $4, $5, $6, $7
     where /*VERSION_GUARD*/`,
    params,
  };
}

export async function writeAudit({ userId = null, role = null, action, resource = null, detail = null, ip = null }) {
  const statement = auditStatement({ userId, role, action, resource, detail, ip });
  if (!statement) return null;
  await sql(statement.sql, statement.params);
  return true;
}

export async function listAudit({ limit = 100 } = {}) {
  const safeLimit = Math.max(1, Math.min(Number(limit) || 100, 500));
  return sql(`select * from audit_log order by id desc limit ${safeLimit}`);
}

// Newest-first page over audit_log. Every filter, the cursor and the page
// size are bound values in one SQL statement; no Center app is loaded.
export async function listAuditPage({
  person = null,
  actions = null,
  from = null,
  to = null,
  cursor = null,
  limit = 50,
  execute = sql,
} = {}) {
  const clauses = [];
  const params = [];
  if (person) {
    params.push(String(person));
    clauses.push(`user_id = $${params.length}`);
  }
  if (Array.isArray(actions)) {
    if (actions.length === 0) return { entries: [], nextCursor: null };
    const marks = actions.map((action) => {
      params.push(String(action));
      return `$${params.length}`;
    });
    clauses.push(`action in (${marks.join(", ")})`);
  }
  if (from) {
    params.push(new Date(from).toISOString());
    clauses.push(`created_at >= $${params.length}`);
  }
  if (to) {
    params.push(new Date(to).toISOString());
    clauses.push(`created_at < $${params.length}`);
  }
  if (cursor != null) {
    params.push(Number(cursor));
    clauses.push(`id < $${params.length}`);
  }
  const safeLimit = Math.max(1, Math.min(Number(limit) || 50, 50));
  params.push(safeLimit + 1);
  const where = clauses.length > 0 ? `where ${clauses.join(" and ")}` : "";
  const rows = await execute(
    `select id, user_id, role, action, resource, detail, ip, created_at
     from audit_log ${where}
     order by id desc
     limit $${params.length}`,
    params,
  );
  const hasMore = rows.length > safeLimit;
  const entries = hasMore ? rows.slice(0, safeLimit) : rows;
  const nextCursor = hasMore ? String(entries[entries.length - 1].id) : null;
  return { entries, nextCursor };
}

// Telnyx Edge does not pass a usable caller address: x-forwarded-for and
// x-real-ip carry platform-internal values and the first x-forwarded-for hop
// varies between requests. Read an address only from a header the owner names
// as overwritten by their platform (CC_CLIENT_IP_HEADER); otherwise return
// null and let per-username limits plus the global slow-down do the work.
export function trustedClientIpHeader(env = process.env) {
  const name = String(env?.CC_CLIENT_IP_HEADER ?? "").trim().toLowerCase();
  return /^[a-z0-9-]{2,40}$/.test(name) ? name : null;
}

export function requestIp(request, env = process.env) {
  const header = trustedClientIpHeader(env);
  if (!header) return null;
  const raw = request?.headers?.get?.(header);
  if (!raw) return null;
  const first = String(raw).split(",")[0].trim();
  return first || null;
}

export function cookieToken(headers) {
  const cookies = parseCookieHeader(headers?.get?.("cookie"));
  return cookies[OPERATOR_COOKIE] || null;
}

export function isUserSessionToken(token) {
  return typeof token === "string" && token.startsWith("u1.");
}

export async function viewerFromCookieToken(token, { now = Date.now(), env = process.env } = {}) {
  if (!token) return null;
  if (isUserSessionToken(token)) {
    const resolved = await resolveUserSession(token, { now, env });
    return resolved.ok ? resolved.identity : null;
  }
  const password = operatorPassword(env);
  if (password && verifySessionToken(token, password, now)) {
    return { id: "operator", name: "Operator", kind: "operator", role: "admin", agentId: null };
  }
  return null;
}
