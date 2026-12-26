// Named read questions answered inside the Center. A site copy sends only the
// name and arguments; only the JSON answer travels back.
import {
  publicPerson,
  roleRecordsFrom,
  roleRecord,
  permissionsForRole,
  viewerPermissions,
  canViewAllPermissions,
  ownOnlyPermissions,
  hasPermission,
  personLoginEnabled,
  roleTakesCalls,
} from "../access.mjs";
import { pendingHistoryRows } from "../history/read.mjs";
import { callFacts } from "../history/facts.mjs";
import { telnyxConfig } from "../mode.mjs";
import { recordingRowsFromState } from "../recording/call-rules.mjs";
import { sendDeps as buildSendDeps } from "./send-deps.mjs";
import { answerBytes, SMALL_ANSWER_BYTES } from "./small-questions.mjs";
import { createClient } from "./client.mjs";
import { engineFromCallRecords } from "./calls.mjs";
import { listDrafts } from "./drafts.mjs";
import { menusView } from "./menus.mjs";
import {
  findCallWithLegs,
  finishedStateForViewer,
  snapshotWithHistory,
  stateForViewer,
} from "./reads.mjs";
import { staffStateFromRecords } from "./staff-state.mjs";
import { listRoleRecords } from "./roles.mjs";
import { lineIdsFromSkills } from "../line-staff.mjs";
import { testStaffOverride } from "./test-support.mjs";
import { actionDenial, checkPersonViewer, personViewer } from "../viewer-rules.mjs";

const EMPTY_HISTORY = {
  async read() {
    return [];
  },
  async readAll() {
    return [];
  },
};

function clone(value) {
  return value === undefined ? undefined : JSON.parse(JSON.stringify(value));
}

// Small questions read the Center's own records without cloning every record.
function recordsOf(ctx) {
  const center = ctx?.center;
  if (center && typeof center.records === "function") return center.records() ?? {};
  return center?.read?.() ?? {};
}

function appView(ctx) {
  const center = ctx.center;
  const historyStore = ctx.historyStore ?? EMPTY_HISTORY;
  return {
    center,
    historyStore,
    env: ctx.env,
    ...(typeof ctx.switches === "function" ? { switches: ctx.switches } : {}),
    read(viewer, options) {
      return createClient({ center, clock: ctx.clock }).read(viewer, options);
    },
    callRecord(callId) {
      const records = center.read();
      return records[`call:${callId}`] ?? records[`history:${callId}`]?.call ?? null;
    },
  };
}

function deniedError(status, code, message) {
  return Object.assign(new Error(message || "Sign in to continue."), {
    status,
    code: code || "SIGNED_OUT",
  });
}

// Resolves who is asking inside the same Center question that reads the data:
// a live session/person check for person sign-in, or the already-checked
// viewer from a legacy route. Never a cached copy, so removed access stops at
// once.
function ctxNow(ctx) {
  if (typeof ctx?.clock === "function") {
    const value = Number(ctx.clock());
    if (Number.isFinite(value)) return value;
  }
  return Date.now();
}

function questionViewer(ctx, args = {}, options = {}) {
  if (args?.viewer) return args.viewer;
  if (Object.prototype.hasOwnProperty.call(args ?? {}, "sessionId")) {
    const records = ctx.center.read();
    const found = sessionRecord(records, args.sessionId);
    if (!found) throw deniedError(401, "SIGNED_OUT", "Sign in again.");
    const now = ctxNow(ctx);
    const roleFirst = typeof options?.roleFirstAction === "string" ? options.roleFirstAction : "";
    if (found.person && found.person.active && found.session) {
      const expires = Date.parse(found.session.expires_at);
      const expired = !Number.isFinite(expires) || expires <= now;
      if (!found.session.revoked_at && !expired && roleFirst && !hasPermission(found.permissions, roleFirst)) {
        throw deniedError(403, "FORBIDDEN", `Role ${found.role_name || found.person.role} cannot perform ${roleFirst}.`);
      }
    }
    const check = checkPersonViewer({
      person: found.person,
      session: found.session,
      staff: found.staff,
      now,
      allowFinishing: options?.allowFinishing !== false,
    });
    if (!check.ok) throw deniedError(check.status, check.code, check.message);
    return personViewer(found.person, found.session, check.staff ?? found.staff, {
      permissions: found.permissions,
      role_name: found.role_name,
    });
  }
  return { role: "admin" };
}

// Role and live access rules for a named action travel inside the same
// question, so the page route does not spend a second Center trip on them.
function questionAction(viewer, args = {}, now = undefined) {
  const action = typeof args?.questionAction === "string" ? args.questionAction : "";
  if (!action) return;
  const denial = actionDenial(viewer, action, now);
  if (denial) throw deniedError(denial.status, denial.code, denial.message);
}

function publicQuestionViewer(viewer) {
  const permissions = viewerPermissions(viewer);
  const records = roleRecord([], viewer.role);
  return {
    id: viewer.id ?? null,
    name: viewer.name || "Signed-in viewer",
    kind: viewer.kind,
    role: viewer.role ?? "admin",
    role_name: viewer.role_name || records?.name || viewer.role || "Admin",
    permissions,
    agentId: viewer.agentId ?? null,
  };
}

function personFor(records, args) {
  if (args?.person && typeof args.person === "object") return args.person;
  if (args?.personId) return records[`person:${args.personId}`] ?? null;
  return null;
}

function staffFor(records, person) {
  return staffStateFromRecords(records, person, testStaffOverride(person?.staff_id));
}

function peopleFrom(records) {
  return Object.entries(records)
    .filter(([key, value]) => key.startsWith("person:") && value && typeof value === "object")
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([, value]) => value);
}

function lineRows(records) {
  return Object.entries(records)
    .filter(([key, value]) => key.startsWith("queue:") && value && typeof value === "object")
    .map(([key, value]) => {
      const id = String(value.id ?? key.slice("queue:".length));
      return { id, name: value.name || id, skill: value.skill ?? id };
    })
    .sort((a, b) => a.name.localeCompare(b.name));
}

function profileRows(records) {
  const activeByStaff = new Map();
  for (const person of peopleFrom(records)) {
    if (!person?.active || !person.staff_id) continue;
    activeByStaff.set(String(person.staff_id), {
      id: person.id,
      name: person.display_name || person.username,
      username: person.username,
    });
  }
  return Object.entries(records)
    .filter(
      ([key, value]) =>
        key.startsWith("agent:") && value && typeof value === "object" && value.kind !== "clinician",
    )
    .map(([key, value]) => {
      const id = String(value.id ?? key.slice("agent:".length));
      return {
        id,
        display_name: value.display_name || id,
        status: value.status || "Offline",
        skills: Array.isArray(value.skills) ? clone(value.skills) : [],
        linked_person: activeByStaff.get(id) ?? null,
      };
    })
    .sort((a, b) => a.display_name.localeCompare(b.display_name));
}

export function sessionRecord(records, rawId) {
  const id = String(rawId ?? "");
  const session = id ? records[`session:${id}`] ?? null : null;
  if (!session) return null;
  const person = records[`person:${session.user_id}`] ?? null;
  const roles = roleRecordsFrom(records);
  const record = person ? roleRecord(roles, person.role) : null;
  return {
    session: clone(session),
    person: clone(person),
    staff: staffFor(records, person),
    role_name: record?.name ?? person?.role ?? "",
    permissions: person ? permissionsForRole(roles, person.role) : [],
  };
}

export const QUESTIONS = {
  async state(ctx, args = {}) {
    const view = appView(ctx);
    const viewer = questionViewer(ctx, args);
    questionAction(viewer, args, ctxNow(ctx));
    const publicViewer = publicQuestionViewer(viewer);
    const light = args.light === true;
    const since = args.since;
    if (
      since !== undefined &&
      since !== null &&
      since !== "" &&
      Number.isFinite(Number(since)) &&
      Number(since) === ctx.center.version
    ) {
      return {
        version: ctx.center.version,
        unchanged: true,
        message: `nothing since version ${ctx.center.version}`,
        viewer: publicViewer,
      };
    }
    const state = await stateForViewer(view, viewer, { light, env: view.env });
    return {
      ...state,
      viewer: publicViewer,
      drafts: light ? [] : listDrafts(view, viewer),
    };
  },
  async callbacks(ctx, args = {}) {
    const view = appView(ctx);
    const viewer = questionViewer(ctx, args);
    questionAction(viewer, args, ctxNow(ctx));
    const live = view.read(viewer).snapshot?.callbacks ?? [];
    const closed = await QUESTIONS.closedCallbacks(ctx, { viewer });
    const byId = new Map();
    for (const callback of [...closed, ...live]) byId.set(callback.id, callback);
    return [...byId.values()].sort((a, b) =>
      String(b.created_at).localeCompare(String(a.created_at)),
    );
  },
  call(ctx, args = {}) {
    const records = ctx.center.read();
    const id = String(args.callId ?? "");
    return clone(records[`call:${id}`] ?? records[`history:${id}`]?.call ?? null);
  },
  agent(ctx, args = {}) {
    return clone(ctx.center.read()[`agent:${String(args.agentId ?? "")}`] ?? null);
  },
  callback(ctx, args = {}) {
    return clone(ctx.center.read()[`callback:${String(args.callbackId ?? "")}`] ?? null);
  },
  queue(ctx, args = {}) {
    return clone(ctx.center.read()[`queue:${String(args.queueId ?? "")}`] ?? null);
  },
  callWithLegs(ctx, args = {}) {
    return findCallWithLegs(appView(ctx), args.callId);
  },
  snapshotWithHistory(ctx, args = {}) {
    return snapshotWithHistory(appView(ctx), args.viewer ?? null);
  },
  finishedState(ctx, args = {}) {
    const viewer = questionViewer(ctx, args);
    questionAction(viewer, args, ctxNow(ctx));
    return finishedStateForViewer(appView(ctx), viewer, {
      since: args.since ?? null,
      contact: args.contact ?? null,
      limit: args.limit ?? null,
      offset: args.offset ?? 0,
    });
  },
  engineSnapshot(ctx) {
    const records = ctx.center.read();
    const engine = engineFromCallRecords(records);
    return clone(engine.snapshot({ liveOnly: true }));
  },
  async pressPart(ctx, args = {}) {
    const viewer = questionViewer(ctx, args);
    const payload = args.payload ?? {};
    const result = args.result ?? null;
    const agentId = args.agentId ?? null;
    const records = ctx.center.read();
    const callIds = new Set();
    const addCall = (id) => {
      if (id !== undefined && id !== null && String(id) !== "") callIds.add(String(id));
    };
    addCall(payload.callId);
    addCall(payload.input?.callId);
    addCall(result?.call?.id);
    addCall(result?.result?.call?.id);
    addCall(result?.result?.callId);
    const callbackIds = new Set();
    const addCallback = (id) => {
      if (id !== undefined && id !== null && String(id) !== "") callbackIds.add(String(id));
    };
    addCallback(payload.callbackId);
    addCallback(payload.input?.callbackId);
    addCallback(result?.callback?.id);
    addCallback(result?.result?.callback?.id);
    for (const [key, value] of Object.entries(records)) {
      if (!key.startsWith("call:") || !value || typeof value !== "object") continue;
      if (callbackIds.has(String(value.callback_id ?? ""))) {
        addCall(value.id ?? key.slice("call:".length));
      }
    }
    const personId = agentId ?? viewer?.agentId ?? payload?.agentId ?? null;
    const selection = {};
    for (const [key, value] of Object.entries(records)) {
      if (key === "settings" || key.startsWith("queue:")) {
        selection[key] = value;
      } else if (key.startsWith("call:")) {
        if (callIds.has(key.slice("call:".length))) selection[key] = value;
      } else if (key.startsWith("leg:")) {
        if (value && callIds.has(String(value.work_item_id))) selection[key] = value;
      } else if (key.startsWith("agent:")) {
        if (personId && key === `agent:${personId}`) selection[key] = value;
      } else if (key.startsWith("callback:")) {
        const id = String(value?.id ?? key.slice("callback:".length));
        if (
          callbackIds.has(id) ||
          (personId &&
            (value?.agent_id === personId || value?.offered_agent_id === personId))
        ) {
          selection[key] = value;
        }
      }
    }
    const miniCenter = {
      version: ctx.center.version,
      read: () => selection,
      submit: async () => ({}),
      subscribe: () => () => {},
    };
    const scoped = createClient({ center: miniCenter, clock: ctx.clock }).read(viewer, {
      light: false,
    });
    const snapshot = scoped.snapshot ?? {};
    const allCalls = snapshot.calls ?? [];
    const presentCallIds = new Set(allCalls.map((call) => String(call.id)));
    const allCallbacks = snapshot.callbacks ?? [];
    const presentCallbackIds = new Set(allCallbacks.map((callback) => String(callback.id)));
    return {
      version: ctx.center.version,
      partial: true,
      agentId: personId,
      mode: telnyxConfig(ctx?.env ?? undefined).mode,
      softphone: scoped.softphone,
      viewer: publicQuestionViewer(viewer),
      removedCallIds: [...callIds].filter((id) => !presentCallIds.has(id)),
      removedCallbackIds: [...callbackIds].filter((id) => !presentCallbackIds.has(id)),
      snapshot: {
        calls: allCalls.filter((call) => callIds.has(String(call.id))),
        legs: (snapshot.legs ?? []).filter((leg) => callIds.has(String(leg.work_item_id))),
        agents: (snapshot.agents ?? []).filter((agent) => personId && agent.id === personId),
        callbacks: allCallbacks.filter(
          (callback) =>
            callbackIds.has(String(callback.id)) ||
            (personId &&
              (callback.agent_id === personId || callback.offered_agent_id === personId)),
        ),
      },
    };
  },
  drafts(ctx, args = {}) {
    const viewer = questionViewer(ctx, args);
    return listDrafts(appView(ctx), viewer);
  },
  menus(ctx, args = {}) {
    const viewer = questionViewer(ctx, args);
    questionAction(
      viewer,
      {
        ...args,
        questionAction:
          typeof args?.questionAction === "string" && args.questionAction
            ? args.questionAction
            : "state:full",
      },
      ctxNow(ctx),
    );
    const records = ctx.center.read();
    return menusView(records, {
      canEdit: actionDenial(viewer, "routing:write", ctxNow(ctx)) === null,
    });
  },
  session(ctx, args = {}) {
    return sessionRecord(ctx.center.read(), args.sessionId);
  },
  staffState(ctx, args = {}) {
    const records = ctx.center.read();
    const person = personFor(records, args);
    return staffFor(records, person);
  },
  personNames(ctx, args = {}) {
    const viewer = questionViewer(ctx, args, {
      roleFirstAction: "audit:read",
      allowFinishing: false,
    });
    questionAction(viewer, { questionAction: "audit:read" }, ctxNow(ctx));
    const records = ctx.center.read();
    const ids = Array.isArray(args.ids) ? args.ids : [];
    const out = [];
    const seen = new Set();
    for (const raw of ids) {
      const id = String(raw ?? "").trim();
      if (!id || seen.has(id)) continue;
      seen.add(id);
      const person = records[`person:${id}`];
      if (!person || typeof person !== "object") continue;
      const name = String(person.display_name || person.username || "").trim();
      if (name) out.push({ id, name });
    }
    return out;
  },
  loginRecord(ctx, args = {}) {
    const target = String(args.username ?? "").trim().toLowerCase();
    if (!target) return null;
    const person = peopleFrom(ctx.center.read()).find(
      (item) => String(item?.username ?? "").trim().toLowerCase() === target,
    );
    if (!person) return null;
    return {
      hash: person.password_hash,
      salt: person.password_salt,
      active: Boolean(person.active),
      version: person.version,
    };
  },
  hasActiveAdmin(ctx) {
    return peopleFrom(ctx.center.read()).some(
      (person) => person?.active && person?.role === "admin",
    );
  },
  people(ctx, args = {}) {
    const viewer = questionViewer(ctx, args, {
      roleFirstAction: "users:manage",
      allowFinishing: false,
    });
    questionAction(viewer, args, ctxNow(ctx));
    const records = ctx.center.read();
    const rows = peopleFrom(records).map((person) => {
      const staff = staffFor(records, person);
      return {
        ...publicPerson(person),
        work: {
          on_call: staff.on_call || (staff.liveCall ? "inbound" : null),
          offered: staff.offered,
          wrap_up: staff.wrapUp,
          available: staff.status === "Available",
        },
      };
    });
    if (args.withProfiles === true) {
      return {
        people: rows,
        lines: lineRows(records),
        profiles: profileRows(records),
        roles: listRoleRecords(records),
      };
    }
    return rows;
  },
  bootstrapLines(ctx) {
    return lineRows(recordsOf(ctx));
  },
  staffProfiles(ctx, args = {}) {
    const viewer = questionViewer(ctx, args, {
      roleFirstAction: "users:manage",
      allowFinishing: false,
    });
    questionAction(viewer, args, ctxNow(ctx));
    const records = ctx.center.read();
    return {
      lines: lineRows(records),
      profiles: profileRows(records),
      roles: listRoleRecords(records),
    };
  },
  lineStaff(ctx, args = {}) {
    const viewer = questionViewer(ctx, args, {
      roleFirstAction: "lines:manage",
      allowFinishing: false,
    });
    questionAction(viewer, args, ctxNow(ctx));
    const records = ctx.center.read();
    const lines = lineRows(records);
    if (personLoginEnabled()) {
      const roles = roleRecordsFrom(records);
      const people = peopleFrom(records)
        .filter((person) => {
          if (!person?.active) return false;
          const staffId = String(person.staff_id ?? "").trim();
          if (!staffId) return false;
          if (!roleTakesCalls(roleRecord(roles, person.role))) return false;
          const profile = records[`agent:${staffId}`];
          return Boolean(profile && typeof profile === "object" && profile.kind !== "clinician");
        })
        .map((person) => {
          const staffId = String(person.staff_id).trim();
          const profile = records[`agent:${staffId}`];
          const name =
            String(person.display_name || person.username || profile?.display_name || "").trim() ||
            "Staff";
          return {
            staff_id: staffId,
            name,
            line_ids: lineIdsFromSkills(profile.skills, lines),
          };
        })
        .sort((a, b) => a.name.localeCompare(b.name) || a.staff_id.localeCompare(b.staff_id));
      return { people, lines };
    }
    const linked = new Map(
      peopleFrom(records)
        .filter((person) => person?.active && person.staff_id)
        .map((person) => [String(person.staff_id), person]),
    );
    const people = Object.entries(records)
      .filter(
        ([key, value]) =>
          key.startsWith("agent:") && value && typeof value === "object" && value.kind !== "clinician",
      )
      .map(([key, profile]) => {
        const staffId = String(profile.id ?? key.slice("agent:".length));
        const person = linked.get(staffId);
        const name =
          String(person?.display_name || profile.display_name || person?.username || "").trim() ||
          "Staff";
        return {
          staff_id: staffId,
          name,
          line_ids: lineIdsFromSkills(profile.skills, lines),
        };
      })
      .sort((a, b) => a.name.localeCompare(b.name) || a.staff_id.localeCompare(b.staff_id));
    return { people, lines };
  },
  roles(ctx, args = {}) {
    const viewer = questionViewer(ctx, args, {
      roleFirstAction: "roles:manage",
      allowFinishing: false,
    });
    questionAction(viewer, args, ctxNow(ctx));
    const records = ctx.center.read();
    const roles = listRoleRecords(records);
    if (args.withPeople !== true) return roles;
    const calls = Object.entries(records)
      .filter(([key, call]) => key.startsWith("call:") && call && typeof call === "object")
      .map(([, call]) => call);
    const people = peopleFrom(records).map((person) => {
      const staff = staffFor(records, person);
      const staffId = person.staff_id ?? null;
      const supervising = [];
      if (staffId) {
        for (const call of calls) {
          if (call.state === "ended") continue;
          if (Array.isArray(call.listen) && call.listen.includes(staffId) && !supervising.includes("listen")) {
            supervising.push("listen");
          }
          if (
            Array.isArray(call.coach) &&
            call.coach.some((item) => item && item.by === staffId) &&
            !supervising.includes("coach")
          ) {
            supervising.push("coach");
          }
          if (call.joining && call.joining.agentId === staffId && !supervising.includes("join")) {
            supervising.push("join");
          }
        }
      }
      return {
        id: person.id,
        display_name: person.display_name || person.username || person.id,
        role: person.role,
        active: Boolean(person.active),
        staff_id: staffId,
        work: {
          on_call: staff.on_call || (staff.liveCall ? "inbound" : null),
          offered: staff.offered,
          wrap_up: staff.wrapUp,
          available: staff.status === "Available",
        },
        supervising,
      };
    });
    return { roles, people };
  },
  closedCallbacks(ctx, args = {}) {
    const records = ctx.center.read();
    const viewer = args.viewer ?? questionViewer(ctx, { ...args, viewer: undefined });
    const open = new Set(["pending", "calling", "failed"]);
    let rows = Object.entries(records)
      .filter(([key]) => key.startsWith("callback:"))
      .map(([, value]) => value)
      .filter((value) => value && typeof value === "object" && value.status && !open.has(value.status));
    const permissions = viewerPermissions(viewer);
    if (!canViewAllPermissions(permissions)) {
      if (hasPermission(permissions, "call:own") && viewer.agentId) {
        rows = rows.filter((row) => row.agent_id === viewer.agentId);
      } else {
        rows = [];
      }
    }
    return clone(rows);
  },
  pendingHistory(ctx, args = {}) {
    const entries = pendingHistoryRows(recordsOf(ctx));
    if (args && typeof args === "object") {
      if (args.count === true) return { count: entries.length };
      if (args.page === true) {
        const sorted = [...entries].sort(
          (a, b) =>
            Number(a.finishedAt ?? 0) - Number(b.finishedAt ?? 0) ||
            String(a.id).localeCompare(String(b.id)),
        );
        const afterAt = Number(args.afterFinishedAt);
        const hasAfter =
          args.afterFinishedAt !== undefined &&
          args.afterFinishedAt !== null &&
          args.afterId !== undefined &&
          args.afterId !== null &&
          Number.isFinite(afterAt);
        const afterId = hasAfter ? String(args.afterId) : null;
        const limit =
          Number.isInteger(args.limit) && args.limit > 0 ? args.limit : 25;
        const budget = SMALL_ANSWER_BYTES - 1024;
        const picked = [];
        let used = 128;
        let index = 0;
        while (hasAfter && index < sorted.length) {
          const at = Number(sorted[index].finishedAt ?? 0);
          const id = String(sorted[index].id);
          if (at > afterAt || (at === afterAt && id > afterId)) break;
          index += 1;
        }
        let more = false;
        for (; index < sorted.length; index += 1) {
          if (picked.length >= limit) {
            more = true;
            break;
          }
          const entry = sorted[index];
          const bytes = answerBytes(entry);
          const separator = picked.length > 0 ? 1 : 0;
          if (picked.length > 0 && used + separator + bytes > budget) {
            more = true;
            break;
          }
          picked.push(entry);
          used += separator + bytes;
        }
        const last = picked.at(-1);
        return {
          entries: clone(picked),
          next:
            more && last
              ? { finishedAt: Number(last.finishedAt ?? 0), id: String(last.id) }
              : null,
        };
      }
    }
    return clone(entries);
  },
  supervisionSweep(ctx) {
    const records = recordsOf(ctx);
    const calls = [];
    for (const [key, value] of Object.entries(records ?? {})) {
      if (!key.startsWith("call:") || !value || typeof value !== "object") continue;
      if (!Array.isArray(value.supervision) || value.supervision.length === 0) continue;
      const supervision = [];
      for (const entry of value.supervision) {
        if (!entry || typeof entry !== "object") continue;
        supervision.push({
          id: entry.id ?? null,
          state: entry.state ?? null,
          started_at: entry.started_at ?? null,
        });
      }
      calls.push({
        id: value.id ?? key.slice("call:".length),
        supervision,
      });
    }
    const pending = pendingHistoryRows(records)
      .filter((entry) => String(entry?.audit?.action ?? "").startsWith("supervision."))
      .map((entry) => clone(entry));
    return { calls, pending };
  },
  recordingPendingRows(ctx) {
    return clone(recordingRowsFromState(recordsOf(ctx)));
  },
  endedCallFacts(ctx) {
    const records = ctx.center.read() ?? {};
    const byId = new Map();
    const add = (call, rank) => {
      if (!call || typeof call !== "object") return;
      if (!["ended", "transferred"].includes(call.state)) return;
      const id = String(call.id ?? "");
      if (!id) return;
      const existing = byId.get(id);
      if (existing && existing.rank >= rank) return;
      byId.set(id, { rank, call });
    };
    const timeOf = (value) => {
      const parsed = Date.parse(String(value ?? ""));
      return Number.isFinite(parsed) ? parsed : 0;
    };
    for (const [key, value] of Object.entries(records)) {
      if (!value || typeof value !== "object") continue;
      if (key.startsWith("call:")) {
        add(value, timeOf(value.ended_at ?? value.updated_at ?? value.created_at));
      } else if (key.startsWith("history:") && !value.kind && value.call) {
        const finished = Number(value.finishedAt);
        const rank = Number.isFinite(finished)
          ? finished
          : timeOf(value.call.ended_at ?? value.call.updated_at ?? value.call.created_at);
        add(value.call, rank);
      }
    }
    const lines = {};
    for (const [key, value] of Object.entries(records)) {
      if (!key.startsWith("queue:") || !value || typeof value !== "object") continue;
      const name = value.name ?? value.label ?? value.title;
      if (typeof name === "string" && name.trim() !== "") lines[key.slice("queue:".length)] = name;
    }
    const people = {};
    for (const [key, value] of Object.entries(records)) {
      if (!key.startsWith("person:") || !value || typeof value !== "object" || value.active === false) continue;
      const staffId = typeof value.staff_id === "string" ? value.staff_id.trim() : "";
      const name = typeof value.display_name === "string" ? value.display_name.trim() : "";
      if (staffId && name) people[staffId] = name;
    }
    for (const [key, value] of Object.entries(records)) {
      if (!key.startsWith("agent:") || !value || typeof value !== "object") continue;
      const agentId = key.slice("agent:".length);
      const name = typeof value.display_name === "string" ? value.display_name.trim() : "";
      if (agentId && name && !Object.hasOwn(people, agentId)) people[agentId] = name;
    }
    return { facts: [...byId.values()].map((item) => callFacts(item.call)), lines, people };
  },
  sendDeps(ctx, args = {}) {
    return clone(buildSendDeps(recordsOf(ctx), { ...args, env: ctx?.env ?? args?.env }));
  },
};

export async function answerQuestion(ctx, name, args) {
  const question = QUESTIONS[String(name ?? "")];
  if (typeof question !== "function") {
    throw Object.assign(new Error(`unknown question: ${name ?? ""}`), {
      code: "CENTER_UNKNOWN_QUESTION",
      status: 400,
    });
  }
  return question(ctx, args ?? {});
}
