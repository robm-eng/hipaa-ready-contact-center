import { batchSql, sql } from "../db.mjs";
import { normalizeAudit, normalizeShift } from "./read.mjs";
import { callFacts } from "./facts.mjs";
import { createYielder } from "../reports/yield.mjs";

const FACTS_PAGE = 1500;
const FACTS_PAGE_BYTES = 4 * 1024 * 1024;
const FALLBACK_GROUP = 50;

function normalizeEntry(entry) {
  const id = String(entry?.id ?? "").trim();
  if (!id) throw new TypeError("history entry needs an id");
  const finishedAt = Number(entry.finishedAt);
  if (!Number.isFinite(finishedAt)) {
    throw new TypeError(`history entry ${id} needs a numeric finishedAt`);
  }
  if (entry.kind === "audit") {
    const audit = normalizeAudit(entry.audit, finishedAt);
    if (!audit) throw new TypeError(`history entry ${id} needs an audit object`);
    return { id, kind: "audit", audit, finishedAt };
  }
  if (entry.kind === "shift") {
    const shift = normalizeShift(entry.shift, finishedAt);
    if (!shift) throw new TypeError(`history entry ${id} needs a shift object`);
    return { id, kind: "shift", shift, finishedAt };
  }
  if (!entry.call || typeof entry.call !== "object" || Array.isArray(entry.call)) {
    throw new TypeError(`history entry ${id} needs a call object`);
  }
  const legs = entry.legs ?? [];
  if (!Array.isArray(legs)) throw new TypeError(`history entry ${id} legs must be an array`);
  const normalizedLegs = legs.map((leg, index) => {
    if (!leg || typeof leg !== "object" || Array.isArray(leg)) {
      throw new TypeError(`history entry ${id} leg ${index} must be an object`);
    }
    if (!leg.id) throw new TypeError(`history entry ${id} leg ${index} needs an id`);
    return leg;
  });
  return { id, call: entry.call, legs: normalizedLegs, finishedAt };
}

function parseEntry(callRow, legRows) {
  return {
    id: callRow.call_id,
    finishedAt: Number(callRow.finished_at),
    call: JSON.parse(callRow.call_data),
    legs: legRows.map((row) => JSON.parse(row.leg_data)),
  };
}

function parseAuditRow(row) {
  const finishedAt = Date.parse(String(row.created_at ?? ""));
  return {
    id: row.audit_key,
    kind: "audit",
    finishedAt: Number.isFinite(finishedAt) ? finishedAt : 0,
    audit: normalizeAudit(
      {
        userId: row.user_id,
        role: row.role,
        action: row.action,
        resource: row.resource,
        detail: row.detail,
        at: row.created_at,
      },
      finishedAt,
    ),
  };
}

function parseShiftRow(row) {
  const finishedAt = Date.parse(String(row.at ?? ""));
  const working = row.working === true || Number(row.working) === 1;
  return {
    id: row.shift_key,
    kind: "shift",
    finishedAt: Number.isFinite(finishedAt) ? finishedAt : 0,
    shift: normalizeShift(
      { agent_id: row.agent_id, at: row.at, working },
      finishedAt,
    ),
  };
}

function entriesFromRows(callRows, legRows) {
  const legsByCall = new Map();
  for (const row of legRows) {
    const list = legsByCall.get(row.call_id) ?? [];
    list.push(row);
    legsByCall.set(row.call_id, list);
  }
  return callRows.map((row) => parseEntry(row, legsByCall.get(row.call_id) ?? []));
}

function filterClauses(filters = {}) {
  const clauses = [];
  const params = [];
  const add = (clause, value) => {
    clauses.push(clause);
    params.push(value);
  };
  if (filters.contactId) add("contact_id = ?", String(filters.contactId));
  if (filters.queueId) add("queue_id = ?", String(filters.queueId));
  if (filters.agentId) add("agent_id = ?", String(filters.agentId));
  if (filters.direction) add("direction = ?", String(filters.direction));
  if (filters.state) add("state = ?", String(filters.state));
  if (filters.disposition) add("disposition = ?", String(filters.disposition));
  if (filters.visibleAgentId) {
    const agentId = String(filters.visibleAgentId);
    const escaped = JSON.stringify(agentId).slice(1, -1);
    clauses.push("(agent_id = ? or instr(call_data, ?) > 0 or instr(call_data, ?) > 0)");
    params.push(
      agentId,
      `"agent_id":"${escaped}"`,
      `"agent_id": "${escaped}"`,
    );
  }
  if (filters.since) {
    const sinceMs = Date.parse(String(filters.since));
    if (Number.isFinite(sinceMs)) add("created_at >= ?", new Date(sinceMs).toISOString());
  }
  if (filters.until) {
    const untilMs = Date.parse(String(filters.until));
    if (Number.isFinite(untilMs)) add("created_at <= ?", new Date(untilMs).toISOString());
  }
  return { clauses, params };
}

function whereSql(clauses) {
  return clauses.length > 0 ? `where ${clauses.join(" and ")}` : "";
}

// One row per call and one per leg in the local database / Edge SQLDB. A write
// is one atomic batch; writing the same call id again replaces its row and legs.
export class SqliteHistoryStore {
  constructor({ execute, query } = {}) {
    if (execute) this.execute = execute;
    if (query) this.query = query;
  }

  async execute(statements) {
    return batchSql(statements);
  }

  async query(statement, params) {
    return sql(statement, params);
  }

  async write(entries) {
    if (!Array.isArray(entries)) throw new TypeError("history write needs an array");
    const normalized = entries.map(normalizeEntry);
    if (normalized.length === 0) return;
    const writtenAt = new Date().toISOString();
    const statements = [];
    for (const entry of normalized) {
      if (entry.kind === "audit") {
        statements.push({
          sql: `insert into audit_log
            (audit_key, user_id, role, action, resource, detail, ip, created_at)
            values (?, ?, ?, ?, ?, ?, ?, ?)
            on conflict (audit_key) do nothing`,
          params: [
            entry.id,
            entry.audit.userId,
            entry.audit.role,
            entry.audit.action,
            entry.audit.resource,
            entry.audit.detail,
            null,
            entry.audit.at,
          ],
        });
        continue;
      }
      if (entry.kind === "shift") {
        statements.push({
          sql: `insert into shift_log (shift_key, agent_id, at, working)
            values (?, ?, ?, ?)
            on conflict (shift_key) do update set
              agent_id = excluded.agent_id,
              at = excluded.at,
              working = excluded.working`,
          params: [entry.id, entry.shift.agent_id, entry.shift.at, entry.shift.working ? 1 : 0],
        });
        continue;
      }
      const call = entry.call;
      statements.push({
        sql: `insert into call_history
          (call_id, finished_at, created_at, ended_at, caller_number, caller_label,
           contact_id, queue_id, agent_id, direction, state, disposition, call_data,
           facts, written_at)
          values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          on conflict (call_id) do update set
            finished_at = excluded.finished_at,
            created_at = excluded.created_at,
            ended_at = excluded.ended_at,
            caller_number = excluded.caller_number,
            caller_label = excluded.caller_label,
            contact_id = excluded.contact_id,
            queue_id = excluded.queue_id,
            agent_id = excluded.agent_id,
            direction = excluded.direction,
            state = excluded.state,
            disposition = excluded.disposition,
            call_data = excluded.call_data,
            facts = excluded.facts,
            written_at = excluded.written_at`,
        params: [
          entry.id,
          entry.finishedAt,
          call.created_at ?? null,
          call.ended_at ?? null,
          call.caller_number ?? null,
          call.caller_label ?? null,
          call.contact_id ?? null,
          call.queue_id ?? null,
          call.agent_id ?? null,
          call.direction ?? null,
          call.state ?? null,
          call.disposition ?? null,
          JSON.stringify(call),
          JSON.stringify(callFacts(call)),
          writtenAt,
        ],
      });
      statements.push({
        sql: "delete from call_history_legs where call_id = ?",
        params: [entry.id],
      });
      for (const leg of entry.legs) {
        statements.push({
          sql: `insert into call_history_legs (leg_id, call_id, leg_data, written_at)
            values (?, ?, ?, ?)
            on conflict (leg_id) do update set
              call_id = excluded.call_id,
              leg_data = excluded.leg_data,
              written_at = excluded.written_at`,
          params: [leg.id, entry.id, JSON.stringify(leg), writtenAt],
        });
      }
    }
    await this.execute(statements);
  }

  async read(ids) {
    const list = [...new Set((ids ?? []).map(String).filter(Boolean))];
    if (list.length === 0) return [];
    const marks = list.map(() => "?").join(",");
    const results = await this.execute([
      {
        sql: `select call_id, finished_at, call_data from call_history
              where call_id in (${marks}) order by call_id`,
        params: list,
      },
      {
        sql: `select leg_id, call_id, leg_data from call_history_legs
              where call_id in (${marks}) order by leg_id`,
        params: list,
      },
      {
        sql: `select audit_key, user_id, role, action, resource, detail, created_at from audit_log
              where audit_key in (${marks}) order by audit_key`,
        params: list,
      },
      {
        sql: `select shift_key, agent_id, at, working from shift_log
              where shift_key in (${marks}) order by shift_key`,
        params: list,
      },
    ]);
    return [
      ...entriesFromRows(results[0]?.results ?? [], results[1]?.results ?? []),
      ...(results[2]?.results ?? []).map(parseAuditRow).filter((entry) => entry.audit),
      ...(results[3]?.results ?? [])
        .map(parseShiftRow)
        .filter((entry) => entry.shift),
    ];
  }

  async readAudits() {
    const results = await this.execute([
      {
        sql: `select audit_key, user_id, role, action, resource, detail, created_at from audit_log
              where action like 'supervision.%' order by audit_key`,
        params: [],
      },
    ]);
    return (results[0]?.results ?? []).map(parseAuditRow).filter((entry) => entry.audit);
  }

  // Facts for calls ended in [fromMs, toMs), read in 1500-row pages with each
  // trip cut under 4 MiB of fact text. Only the facts column is selected for
  // the range; rows with missing or malformed facts are rebuilt from their
  // call by id in small groups and never written.
  async readFactsBetween(fromMs, toMs) {
    const from = Number(fromMs);
    const to = Number(toMs);
    if (!Number.isFinite(from) || !Number.isFinite(to) || to <= from) return [];
    const fromIso = new Date(from).toISOString();
    const toIso = new Date(to).toISOString();
    const slots = [];
    const missing = [];
    const sliceDone = createYielder();
    let cursorEnded = null;
    let cursorId = null;
    while (true) {
      const cursorClause =
        cursorEnded === null
          ? ""
          : " and (ended_at > ? or (ended_at = ? and call_id > ?))";
      const params = [fromIso, toIso];
      if (cursorEnded !== null) params.push(cursorEnded, cursorEnded, cursorId);
      params.push(FACTS_PAGE + 1, FACTS_PAGE, FACTS_PAGE_BYTES);
      { const pause = sliceDone(true); if (pause) await pause; }
      const results = await this.execute([
        {
          sql: `with page as (
                  select call_id, ended_at, facts,
                         row_number() over () as rn,
                         sum(length(cast(coalesce(facts, '') as blob))) over (
                           rows between unbounded preceding and current row
                         ) as total_bytes
                  from (
                    select call_id, ended_at, facts
                    from call_history
                    where ended_at >= ? and ended_at < ?${cursorClause}
                    order by ended_at asc, call_id asc limit ?
                  )
                )
                select call_id, ended_at, facts, (select count(*) from page) as fetched
                from page
                where rn <= ? and (total_bytes < ? or rn = 1)
                order by rn`,
          params,
        },
      ]);
      const page = results[0]?.results ?? [];
      if (page.length === 0) break;
      const fetched = Number(page[0]?.fetched);
      const last = page[page.length - 1];
      cursorEnded = last.ended_at;
      cursorId = last.call_id;
      const more = Number.isFinite(fetched) ? fetched > page.length : page.length === FACTS_PAGE;
      for (const row of page) {
        let value = null;
        if (typeof row.facts === "string" && row.facts !== "") {
          try {
            const parsed = JSON.parse(row.facts);
            if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) value = parsed;
          } catch {
            value = null;
          }
        }
        if (value) slots.push(value);
        else {
          missing.push({ slot: slots.length, id: row.call_id });
          slots.push(null);
        }
        { const pause = sliceDone(); if (pause) await pause; }
      }
      if (!more) break;
    }
    for (let index = 0; index < missing.length; index += FALLBACK_GROUP) {
      const group = missing.slice(index, index + FALLBACK_GROUP);
      const entries = await this.read(group.map((item) => item.id));
      const calls = new Map();
      for (const entry of entries) {
        if (entry?.call) calls.set(entry.id, entry.call);
      }
      for (const item of group) {
        const call = calls.get(item.id);
        if (call) slots[item.slot] = callFacts(call);
        { const pause = sliceDone(); if (pause) await pause; }
      }
    }
    return slots.filter(Boolean);
  }

  async readAll() {
    const results = await this.execute([
      {
        sql: `select call_id, finished_at, call_data from call_history`,
        params: [],
      },
      {
        sql: `select leg_id, call_id, leg_data from call_history_legs`,
        params: [],
      },
    ]);
    return entriesFromRows(results[0]?.results ?? [], results[1]?.results ?? []);
  }

  async readFiltered(filters = {}, { limit = null } = {}) {
    const maxRows = limit === null || limit === undefined ? null : Math.floor(Number(limit));
    if (maxRows !== null && (!Number.isFinite(maxRows) || maxRows <= 0)) return [];
    const { clauses, params } = filterClauses(filters);
    const where = whereSql(clauses);
    const limitSql = maxRows !== null ? " limit ?" : "";
    const queryParams = maxRows !== null ? [...params, maxRows] : params;
    const order = "order by created_at desc, call_id asc";
    const results = await this.execute([
      {
        sql: `select call_id, finished_at, call_data from call_history ${where} ${order}${limitSql}`,
        params: queryParams,
      },
      {
        sql: `select leg_id, call_id, leg_data from call_history_legs
          where call_id in (
            select call_id from call_history ${where} ${order}${limitSql}
          ) order by leg_id`,
        params: queryParams,
      },
    ]);
    return entriesFromRows(results[0]?.results ?? [], results[1]?.results ?? []);
  }

  async readWindow(filters = {}, { since, newest = 6 } = {}) {
    const sinceMs = Date.parse(String(since ?? ""));
    if (!Number.isFinite(sinceMs)) return this.readFiltered(filters, { limit: null });
    const rowLimit = Math.max(1, Math.floor(Number(newest) || 6));
    const { clauses, params } = filterClauses(filters);
    const baseWhere = whereSql(clauses);
    const sinceWhere = `${baseWhere ? `${baseWhere} and ` : "where "}created_at >= ?`;
    const sinceIso = new Date(sinceMs).toISOString();
    const order = "order by created_at desc, call_id asc";
    const results = await this.execute([
      {
        sql: `select call_id, finished_at, call_data from call_history
          ${sinceWhere} ${order}`,
        params: [...params, sinceIso],
      },
      {
        sql: `select call_id, finished_at, call_data from call_history
          ${baseWhere} ${order} limit ?`,
        params: [...params, rowLimit],
      },
      {
        sql: `select leg_id, call_id, leg_data from call_history_legs
          where call_id in (
            select call_id from call_history ${sinceWhere}
            union
            select call_id from call_history where call_id in (
              select call_id from call_history ${baseWhere} ${order} limit ?
            )
          ) order by leg_id`,
        params: [...params, sinceIso, ...params, rowLimit],
      },
    ]);
    const byId = new Map();
    for (const row of [...(results[0]?.results ?? []), ...(results[1]?.results ?? [])]) {
      if (!byId.has(row.call_id)) byId.set(row.call_id, row);
    }
    const entries = entriesFromRows([...byId.values()], results[2]?.results ?? []);
    entries.sort((a, b) => {
      const byCreated = String(b.call?.created_at ?? "").localeCompare(
        String(a.call?.created_at ?? ""),
      );
      return byCreated !== 0 ? byCreated : String(a.id).localeCompare(String(b.id));
    });
    return entries;
  }

  // Working-time spans for reports: rows whose `at` falls in [fromMs, toMs),
  // plus each person's latest row before the range when it is still working so
  // a span that began earlier can be closed or clipped correctly.
  async readShiftsForRange(fromMs, toMs) {
    const from = Number(fromMs);
    const to = Number(toMs);
    if (!Number.isFinite(from) || !Number.isFinite(to) || to <= from) return [];
    const fromIso = new Date(from).toISOString();
    const toIso = new Date(to).toISOString();
    const rows = [];
    let cursorAt = null;
    let cursorKey = null;
    while (true) {
      const cursorClause =
        cursorAt === null ? "" : " and (at > ? or (at = ? and shift_key > ?))";
      const params = [fromIso, toIso];
      if (cursorAt !== null) params.push(cursorAt, cursorAt, cursorKey);
      params.push(FACTS_PAGE);
      const results = await this.execute([
        {
          sql: `select shift_key, agent_id, at, working from shift_log
                where at >= ? and at < ?${cursorClause}
                order by at asc, shift_key asc limit ?`,
          params,
        },
      ]);
      const page = results[0]?.results ?? [];
      rows.push(...page);
      if (page.length < FACTS_PAGE) break;
      const last = page[page.length - 1];
      cursorAt = last.at;
      cursorKey = last.shift_key;
    }
    const carry = await this.execute([
      {
        sql: `select s.agent_id, s.at, s.working from shift_log s
              where s.at < ? and s.working = true
                and s.shift_key = (
                  select s2.shift_key from shift_log s2
                  where s2.agent_id = s.agent_id and s2.at < ?
                  order by s2.at desc, s2.shift_key desc limit 1
                )`,
        params: [fromIso, fromIso],
      },
    ]);
    rows.push(...(carry[0]?.results ?? []));
    const seen = new Set();
    const out = [];
    for (const row of rows) {
      const key = row.shift_key ?? `${row.agent_id}:${row.at}:${row.working}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({
        agent_id: row.agent_id,
        at: row.at,
        working: row.working === true || Number(row.working) === 1,
      });
    }
    out.sort((a, b) => String(a.at).localeCompare(String(b.at)) || String(a.agent_id).localeCompare(String(b.agent_id)));
    return out;
  }

  // Caller names for one page of report rows, by call id.
  async readCallerNames(ids) {
    const list = [...new Set((Array.isArray(ids) ? ids : []).map(String).filter(Boolean))];
    if (list.length === 0) return {};
    const marks = list.map(() => "?").join(",");
    const results = await this.execute([
      {
        sql: `select call_id, caller_label from call_history where call_id in (${marks})`,
        params: list,
      },
    ]);
    const names = {};
    for (const row of results[0]?.results ?? []) {
      const label = typeof row.caller_label === "string" && row.caller_label.trim() ? row.caller_label : null;
      if (label) names[row.call_id] = label;
    }
    return names;
  }
}
